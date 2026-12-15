package com.g2codeterminal.relay

import android.Manifest
import android.annotation.TargetApi
import android.app.Activity
import android.app.AlertDialog
import android.content.pm.PackageManager
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.Toast
import org.java_websocket.WebSocket
import org.json.JSONObject

/** All UI and lifetime decisions run on the main thread. Only the Start
 * button below can open AudioRecord, even on a forged loopback connection. */
@TargetApi(31)
internal class PhoneCheck(private val activity: Activity, private val allowStartupWait: Boolean) {
    private val main = Handler(Looper.getMainLooper())
    private val audio = activity.getSystemService(AudioManager::class.java)
    private val dialog = AlertDialog.Builder(activity)
        .setTitle("Bluetooth mic check")
        .setMessage("Open My Relay on your glasses now. Keep this screen open. This launch cannot send a chat.")
        .setNegativeButton("Cancel") { _, _ -> finish("ended") }
        .setPositiveButton("Start", null)
        .setOnCancelListener { finish("ended") }
        .create()
    private var connection: WebSocket? = null
    private var launch = ""
    private var capture: HeadsetCheck? = null
    private var ended = false
    private var active = false
    private val expiry = Runnable { finish("blocked", "Mic check timed out.") }

    fun arm() {
        if (!sessions.arm(this)) {
            toast("A mic check is already open.")
            return
        }
        dialog.show()
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).isEnabled = false
        main.postDelayed(expiry, 45_000)
    }

    fun attach(socket: WebSocket, id: String) = main.post {
        if (ended || !socket.isOpen || !dialog.isShowing) {
            report(socket, id, "blocked")
            finish("blocked")
            return@post
        }
        connection = socket
        launch = id
        val headset = runCatching { Headset.discover(audio) }.getOrNull()
        if (headset == null) {
            Log.i(MIC_TAG, "blocked no unique Bluetooth headset input/output pair")
            finish("blocked", "Connect one headset with call audio enabled, then try again.")
            return@post
        }
        val name = headset.sink.productName.toString().take(64)
        dialog.setMessage("Test $name for 15 seconds? Confirm this is your headset.\n\n" +
            "Android may briefly activate an internal mic before the route can be checked or if Bluetooth drops. " +
            "Audio stays on this phone. No recording is saved or sent.")
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).apply {
            isEnabled = true
            filterTouchesWhenObscured = true
            setOnClickListener {
                if (ended || !socket.isOpen || capture != null || !dialog.isShowing ||
                    activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    finish("blocked")
                    return@setOnClickListener
                }
                isEnabled = false
                main.removeCallbacks(expiry)
                main.postDelayed({ finish("lost", "Bluetooth check timed out.") }, 25_000)
                dialog.setMessage("Checking the Bluetooth input…")
                Log.i(MIC_TAG, "phone confirmed requested=BT type=${headset.source.type}")
                capture = HeadsetCheck(audio, headset, ::level, ::complete, allowStartupWait).also { it.start() }
            }
        }
    }

    // A remote peer can only stop this particular check.
    fun cancel() {
        main.post { finish("ended") }
    }

    fun dismiss() = finish("ended")

    private fun level(db: Int) {
        if (ended) return
        val socket = connection
        if (socket == null || !socket.isOpen || !dialog.isShowing) return finish("lost")
        if (!active) {
            active = true
            report(socket, launch, "active")
        }
        dialog.setMessage("Verified Bluetooth input\n\nInput level  $db dBFS\n\nSpeak, then pause. No audio is saved or sent.")
    }

    private fun complete(reason: String) {
        if (ended) return
        when {
            reason == "complete" && active -> finish("ended", "Bluetooth check complete. Exit and reopen My Relay for chat.")
            active -> finish("lost", "Bluetooth route lost. Recording stopped.")
            else -> finish("blocked", "Could not verify the headset input. Recording stopped.")
        }
    }

    private fun finish(event: String, message: String? = null) {
        if (ended) return
        ended = true
        main.removeCallbacksAndMessages(null)
        capture?.stop()
        capture = null
        sessions.release(this)
        connection?.let { report(it, launch, event) }
        connection = null
        dialog.dismiss()
        if (message != null) toast(message)
    }

    private fun toast(text: String) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()

    companion object {
        val sessions = MicSessions<PhoneCheck>()

        fun report(socket: WebSocket, id: String, event: String) {
            if (socket.isOpen) runCatching {
                socket.send(JSONObject().put("t", "bt-check").put("launch", id).put("event", event).toString())
            }
        }
    }
}
