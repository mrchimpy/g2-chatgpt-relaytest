package com.g2codeterminal.relay

import android.annotation.TargetApi
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import org.java_websocket.WebSocket
import org.json.JSONArray
import org.json.JSONObject

/** Owns the two ends of one live dictation. No Android audio is broadcast.
 * The plugin only receives window energies, the extension only receives PCM.
 * All lifecycle events and recorder deliveries are serialized on this object. */
@TargetApi(31)
internal class BluetoothChat(private val audio: AudioManager, private val access: BtAccess) {
    private class Selection(val owner: WebSocket, val input: TurnInput<Headset>, var lastId: Long = 0)
    private class Turn(val owner: WebSocket, val page: WebSocket, val id: Long) {
        lateinit var input: HeadsetCheck
        var lastHeartbeat = SystemClock.elapsedRealtime()
        var submitting = false
        var listening = false
        var samples = 0
    }

    private val main = Handler(Looper.getMainLooper())
    private var selection: Selection? = null
    private var active: Turn? = null

    @Synchronized fun select(conn: WebSocket, headset: Headset?, launch: String) {
        if (!access.enabled || !conn.isOpen) return
        disable()
        selection = Selection(conn, TurnInput(headset))
        conn.send(JSONObject().put("t", "bt-input").put("launch", launch)
            .put("perTurn", headset == null).toString())
    }

    @Synchronized fun disable() {
        selection = null
        active?.let { abort(it, "disabled") }
    }

    @Synchronized fun disconnected(conn: WebSocket) {
        if (selection?.owner === conn) selection = null
        active?.let { if (conn === it.owner || conn === it.page) abort(it, "disconnected") }
    }

    @Synchronized fun pageStatus(conn: WebSocket, phase: String) {
        val turn = active ?: return
        if (conn !== turn.page) return
        when (phase) {
            "listening" -> turn.listening = true
            "error" -> abort(turn, "page_error", notify = false)
        }
    }

    @Synchronized fun blocksOtherInput(conn: WebSocket): Boolean {
        val chosen = selection
        return active != null || (chosen != null && chosen.owner === conn && !chosen.input.glasses)
    }

    @Synchronized fun recording() = active != null

    @Synchronized fun command(conn: WebSocket, msg: JSONObject, page: WebSocket?) {
        val id = msg.optLong("turn", 0)
        val t = msg.optString("t")
        val chosen = selection
        if (t == "bt-start") {
            if (chosen == null || conn !== chosen.owner || !access.enabled ||
                page == null || !page.isOpen || !conn.isOpen || id <= chosen.lastId || active != null) {
                if (active?.owner !== conn || active?.id != id) reject(conn, id)
                return
            }
            chosen.lastId = id
            val headset = chosen.input.begin {
                runCatching { Headset.discover(audio, liveRouting = true) }
                    .onFailure { Log.w(MIC_TAG, "discovery failed ${it.javaClass.simpleName}") }.getOrNull()
            }
            if (headset == null) {
                // No page command or Android capture has started. Only this
                // turn can opt into the existing G2 path on receipt.
                Log.i(MIC_TAG, "turn input=G2 no eligible headset")
                conn.send(JSONObject().put("t", "bt-fallback").put("turn", id).toString())
                return
            }
            val turn = Turn(conn, page, id)
            val start = JSONObject().put("t", "start")
            if (msg.has("chat")) start.put("chat", msg.get("chat"))
            turn.input = HeadsetCheck(audio, headset, {}, { reason -> ended(turn, reason) },
                allowStartupWait = true, deliver = { packet -> deliver(turn, packet) })
            active = turn
            if (runCatching { page.send(start.toString()) }.isFailure) return abort(turn, "page_send")
            Log.i(MIC_TAG, "live start source=BT")
            turn.input.start()
            main.postDelayed({ watch(turn) }, 1000)
            return
        }
        val turn = active ?: return
        if (turn.owner !== conn || turn.id != id) return
        when (t) {
            "bt-alive" -> turn.lastHeartbeat = SystemClock.elapsedRealtime()
            "bt-cancel" -> abort(turn, "cancel", notify = false)
            "bt-stop" -> if (!turn.submitting) {
                if (!turn.listening || turn.samples < 6400) return abort(turn, "not_ready")
                turn.submitting = true
                turn.input.submit()
            }
        }
    }

    @Synchronized private fun watch(turn: Turn) {
        if (active !== turn) return
        if (!turn.owner.isOpen || !turn.page.isOpen || SystemClock.elapsedRealtime() - turn.lastHeartbeat > 5000) {
            abort(turn, "heartbeat_lost")
        } else main.postDelayed({ watch(turn) }, 1000)
    }

    @Synchronized private fun deliver(turn: Turn, packet: BtPcm.Packet): Boolean {
        if (active !== turn || !access.enabled || !turn.owner.isOpen || !turn.page.isOpen) return false
        if (turn.submitting) return true
        return runCatching {
            turn.page.send(packet.pcm)
            if (turn.samples == 0) Relay.update { it.copy(recordingBt = true) }
            turn.samples += packet.pcm.size / 2
            turn.owner.send(JSONObject().put("t", "bt-audio").put("turn", turn.id)
                .put("levels", JSONArray(packet.levels)).toString())
            true
        }.getOrDefault(false)
    }

    @Synchronized private fun ended(turn: Turn, reason: String) {
        if (active !== turn) return
        if (reason != "submit" || !turn.submitting || !access.enabled || !turn.owner.isOpen || !turn.page.isOpen) {
            return abort(turn, reason)
        }
        if (runCatching { turn.page.send("""{"t":"stop"}""") }.isFailure) return abort(turn, "page_send")
        active = null
        Relay.update { it.copy(recordingBt = false) }
        Log.i(MIC_TAG, "live submitted source=BT audioMs=" + turn.samples / 16)
    }

    private fun abort(turn: Turn, reason: String, notify: Boolean = true) {
        active = null
        turn.input.stop()
        Relay.update { it.copy(recordingBt = false) }
        if (turn.page.isOpen && reason != "page_error") runCatching { turn.page.send("""{"t":"cancel"}""") }
        if (notify) reject(turn.owner, turn.id)
        Log.i(MIC_TAG, "live cancelled reason=$reason audioMs=" + turn.samples / 16)
    }

    private fun reject(conn: WebSocket, id: Long) {
        if (conn.isOpen) runCatching { conn.send(JSONObject().put("t", "bt-abort").put("turn", id).toString()) }
    }
}
