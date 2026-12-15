package com.g2codeterminal.relay

import android.annotation.SuppressLint
import android.annotation.TargetApi
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRouting
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import com.g2codeterminal.relay.MicPolicy.Verdict
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.log10

internal const val MIC_TAG = "G2RelayMic"

private fun profile(type: Int) = when (type) {
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "SCO"
    AudioDeviceInfo.TYPE_BLE_HEADSET -> "LE"
    AudioDeviceInfo.TYPE_BUILTIN_MIC -> "internal"
    else -> "other($type)"
}

@TargetApi(31)
internal fun AudioDeviceInfo.port() = MicPolicy.Port(id, type, address.orEmpty())

@TargetApi(31)
internal data class Headset(val sink: AudioDeviceInfo, val source: AudioDeviceInfo, val pair: MicPolicy.Pairing) {
    companion object {
        fun discover(audio: AudioManager): Headset? {
            val outputs = audio.availableCommunicationDevices.filter { it.isSink && MicPolicy.headset(it.type) }
            val inputs = audio.getDevices(AudioManager.GET_DEVICES_INPUTS).filter { it.isSource && MicPolicy.headset(it.type) }
            val pair = MicPolicy.select(outputs.map { it.port() }, inputs.map { it.port() })
            Log.i(MIC_TAG, "discovery outputs=${outputs.map { profile(it.type) }} " +
                "inputs=${inputs.map { profile(it.type) }} eligible=${pair != null}")
            return pair?.let { Headset(outputs.single(), inputs.single(), it) }
        }
    }
}

/**
 * A short foreground-only meter. Only a local phone button can construct it.
 * It has no WebSocket, browser, file or audio-output dependency. No audio
 * leaves this worker. Android exposes the real route only AFTER startRecording.
 */
@TargetApi(31)
internal class HeadsetCheck(
    private val audio: AudioManager,
    private val headset: Headset,
    private val level: (Int) -> Unit,
    private val finished: (String) -> Unit,
    private val allowStartupWait: Boolean,
) {
    private val thread = HandlerThread("G2 microphone check").apply { start() }
    private val worker = Handler(thread.looper)
    private val main = Handler(Looper.getMainLooper())
    private val stopped = AtomicBoolean()
    private var record: AudioRecord? = null
    private var requested = false
    private var changedMode = false
    private var closed = false
    private val samples = ShortArray(3200)
    private val started = SystemClock.elapsedRealtime()
    private var recordingStarted = 0L
    private var verifiedAt: Long? = null
    private var retries = 0
    private var loggedPending = false
    private var lastLevel = 0L

    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) {
            if (removed.any { it.id == headset.source.id || it.id == headset.sink.id }) close("device_removed")
        }
    }
    private val communication = AudioManager.OnCommunicationDeviceChangedListener { device ->
        if (record != null && device?.id != headset.sink.id) close("communication_changed")
    }
    private val routing = AudioRouting.OnRoutingChangedListener {
        // Only poll schedules retries. Callbacks can reject or verify the same
        // recorder, but cannot restart the window or create a second poll loop.
        guarded { record?.let { inspect(it) } }
    }

    fun start() {
        worker.post {
            guarded {
                if (audio.mode != AudioManager.MODE_NORMAL || audio.isMicrophoneMute ||
                    Headset.discover(audio)?.pair != headset.pair) {
                    close("unavailable")
                    return@guarded
                }
                audio.registerAudioDeviceCallback(devices, worker)
                audio.addOnCommunicationDeviceChangedListener({ worker.post(it) }, communication)
                audio.mode = AudioManager.MODE_IN_COMMUNICATION
                changedMode = true
                requested = audio.setCommunicationDevice(headset.sink)
                if (!requested) close("request_denied") else poll()
            }
        }
    }

    fun stop() {
        if (!stopped.compareAndSet(false, true)) return
        worker.postAtFrontOfQueue { close("cancelled") }
    }

    private inline fun guarded(action: () -> Unit) {
        if (closed || stopped.get()) return
        try {
            action()
        } catch (e: Exception) {
            close("unavailable_${e.javaClass.simpleName}")
        }
    }

    // The requested communication device is an OUTPUT. Require its paired
    // Bluetooth INPUT independently, including the Android 16 multi-route API.
    private fun inspect(r: AudioRecord) {
        if (stopped.get()) return close("cancelled")
        if (r.recordingState != AudioRecord.RECORDSTATE_RECORDING) return close("recorder_stopped")
        if (audio.isMicrophoneMute) return close("microphone_muted")
        if (audio.mode != AudioManager.MODE_IN_COMMUNICATION) return close("mode_changed")
        val output = audio.communicationDevice?.port()
        val routes = if (Build.VERSION.SDK_INT >= 36) r.routedDevices else listOfNotNull(r.routedDevice)
        val mics = r.activeMicrophones
        val config = r.activeRecordingConfiguration?.let {
            MicPolicy.Configuration(it.audioDevice?.port(), it.isClientSilenced)
        }
        val now = SystemClock.elapsedRealtime()
        val elapsed = now - recordingStarted
        val verdict = MicPolicy.assess(
            headset.pair, output, routes.map { it.port() }, mics.map { MicPolicy.Mic(it.id, it.type) },
            config, if (allowStartupWait && verifiedAt == null) elapsed else null,
        )
        if (verdict == Verdict.READY && verifiedAt != null) return
        if (verdict == Verdict.PENDING_CONFIG && loggedPending) return
        // Types only. Never log names, addresses, microphone IDs or audio.
        Log.i(MIC_TAG, "check=$verdict output=${output?.type?.let(::profile)} " +
            "routed=${routes.map { profile(it.type) }} mics=${mics.map { profile(it.type) }} " +
            "configPresent=${config != null} configured=${config?.input?.type?.let(::profile)} " +
            "silenced=${config?.silenced} retries=$retries sinceStartMs=$elapsed")
        when (verdict) {
            Verdict.PENDING_CONFIG -> loggedPending = true
            Verdict.READY -> {
                verifiedAt = now
                Log.i(MIC_TAG, "verified input=BT profile=${profile(headset.source.type)} " +
                    "setupMs=${now - started} configWaitMs=$elapsed retries=$retries")
            }
            else -> close(verdict.name.lowercase())
        }
    }

    @SuppressLint("MissingPermission") // checked by the foreground activity at confirmation
    private fun openInput(): AudioRecord? {
        val mono = AudioFormat.CHANNEL_IN_MONO
        val pcm = AudioFormat.ENCODING_PCM_16BIT
        val minimum = AudioRecord.getMinBufferSize(16000, mono, pcm)
        if (minimum <= 0) return null
        val r = AudioRecord.Builder()
            .setAudioSource(MediaRecorder.AudioSource.VOICE_COMMUNICATION)
            .setAudioFormat(AudioFormat.Builder().setSampleRate(16000).setChannelMask(mono).setEncoding(pcm).build())
            .setBufferSizeInBytes(maxOf(minimum, samples.size * 2))
            .build()
        record = r
        if (r.state != AudioRecord.STATE_INITIALIZED || !r.setPreferredDevice(headset.source)) return null
        r.addOnRoutingChangedListener(routing, worker)
        if (stopped.get() || audio.communicationDevice?.port() != headset.pair.sink ||
            audio.getDevices(AudioManager.GET_DEVICES_INPUTS).none { it.port() == headset.pair.source }) return null
        r.startRecording()
        recordingStarted = SystemClock.elapsedRealtime()
        return r
    }

    private fun poll(): Unit = guarded {
        if (record == null) {
            val output = audio.communicationDevice?.port()
            val setupMs = SystemClock.elapsedRealtime() - started
            if (output != headset.pair.sink) {
                if (setupMs >= 8000L) return@guarded close("output_missing")
                worker.postDelayed({ poll() }, 50)
                return@guarded
            }
            Log.i(MIC_TAG, "communication=${profile(output.type)} setupMs=$setupMs")
        }
        val r = record ?: openInput() ?: return@guarded close("input_refused")
        inspect(r)
        if (stopped.get()) return@guarded
        val now = SystemClock.elapsedRealtime()
        val verified = verifiedAt
        if (verified == null) {
            val remaining = MicPolicy.CONFIG_WINDOW_MS - (now - recordingStarted)
            if (remaining <= 0L) return@guarded close("config_timeout")
            worker.postDelayed({ retries++; poll() }, minOf(25L, remaining))
            return@guarded
        }
        if (now - verified >= 15_000L) return@guarded close("complete")

        val n = r.read(samples, 0, samples.size, AudioRecord.READ_NON_BLOCKING)
        if (n < 0) return@guarded close("read_error")
        inspect(r)
        if (stopped.get()) return@guarded
        // Discard startup buffers. Report only a scalar level to the phone.
        if (n > 0 && now - verified >= 300 && now - lastLevel >= 200) {
            var power = 0.0
            for (i in 0 until n) power += samples[i].toDouble() * samples[i]
            val db = (10 * log10((power / n).coerceAtLeast(1.0) / (32768.0 * 32768.0))).toInt()
            lastLevel = now
            main.post { if (!stopped.get()) level(db) }
        }
        samples.fill(0)
        if (now - maxOf(verified, lastLevel) > 2000) return@guarded close("no_frames")
        worker.postDelayed({ poll() }, 80)
    }

    private fun close(reason: String) {
        if (closed) return
        closed = true
        stopped.set(true)
        samples.fill(0)
        record?.let { r ->
            runCatching { r.removeOnRoutingChangedListener(routing) }
            runCatching { r.stop() }
            runCatching { r.release() }
        }
        record = null
        runCatching { audio.unregisterAudioDeviceCallback(devices) }
        runCatching { audio.removeOnCommunicationDeviceChangedListener(communication) }
        if (requested) runCatching { audio.clearCommunicationDevice() }
        if (changedMode) runCatching { audio.mode = AudioManager.MODE_NORMAL }
        Log.i(MIC_TAG, "capture closed reason=$reason elapsedMs=${SystemClock.elapsedRealtime() - started} retries=$retries")
        thread.quitSafely()
        main.post { finished(reason) }
    }
}
