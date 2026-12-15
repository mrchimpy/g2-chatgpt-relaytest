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
    private var verifiedAt = 0L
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
        if (!closed && !stopped.get()) guarded {
            if (record?.let { verified(it) } != true) close("input_changed")
        }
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
    private fun verified(r: AudioRecord): Boolean {
        if (r.recordingState != AudioRecord.RECORDSTATE_RECORDING || audio.isMicrophoneMute ||
            audio.mode != AudioManager.MODE_IN_COMMUNICATION) return false
        val config = r.activeRecordingConfiguration ?: run {
            Log.w(MIC_TAG, "missing active recording configuration")
            return false
        }
        val routes = if (Build.VERSION.SDK_INT >= 36) r.routedDevices else listOfNotNull(r.routedDevice)
        val mics = r.activeMicrophones
        val input = config.audioDevice?.port()
        val ok = MicPolicy.verified(
            headset.pair, audio.communicationDevice?.port(), routes.map { it.port() },
            input, mics.map { MicPolicy.Mic(it.id, it.type) }, config.isClientSilenced,
        )
        if (!ok) Log.w(MIC_TAG, "route rejected routed=${routes.map { profile(it.type) }} " +
            "configured=${input?.type?.let(::profile)} mics=${mics.map { profile(it.type) }} silenced=${config.isClientSilenced}")
        return ok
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
        return r
    }

    private fun poll(): Unit = guarded {
        val now = SystemClock.elapsedRealtime()
        val correctOutput = audio.communicationDevice?.port() == headset.pair.sink
        if (!correctOutput && record == null && now - started < 8000L) {
            worker.postDelayed({ poll() }, 50)
            return@guarded
        }
        if (!correctOutput) return@guarded close("output_missing")
        val r = record ?: openInput() ?: return@guarded close("input_refused")
        if (!verified(r) || stopped.get()) return@guarded close("input_unverified")
        if (verifiedAt == 0L) {
            verifiedAt = SystemClock.elapsedRealtime()
            Log.i(MIC_TAG, "verified input=BT profile=${profile(headset.source.type)} setupMs=${verifiedAt - started}")
        } else if (now - verifiedAt >= 15_000L) {
            return@guarded close("complete")
        }

        val n = r.read(samples, 0, samples.size, AudioRecord.READ_NON_BLOCKING)
        if (n < 0 || !verified(r) || stopped.get()) return@guarded close("input_lost")
        // Discard startup buffers. Report only a scalar level to the phone.
        if (n > 0 && now - verifiedAt >= 300 && now - lastLevel >= 200) {
            var power = 0.0
            for (i in 0 until n) power += samples[i].toDouble() * samples[i]
            val db = (10 * log10((power / n).coerceAtLeast(1.0) / (32768.0 * 32768.0))).toInt()
            lastLevel = now
            main.post { if (!stopped.get()) level(db) }
        }
        samples.fill(0)
        if (now - maxOf(verifiedAt, lastLevel) > 2000) return@guarded close("no_frames")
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
        Log.i(MIC_TAG, "capture closed reason=$reason elapsedMs=${SystemClock.elapsedRealtime() - started}")
        thread.quitSafely()
        main.post { finished(reason) }
    }
}
