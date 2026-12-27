package com.g2codeterminal.relay

import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import java.lang.ref.WeakReference
import java.net.InetSocketAddress
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import org.java_websocket.WebSocket
import org.java_websocket.framing.CloseFrame
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.WebSocketServer
import org.json.JSONException
import org.json.JSONObject

/**
 * WebSocket broker on 127.0.0.1, ported from the prototype's broker.py.
 *
 *   /?role=glasses  the Even plugin: binary = 16 kHz s16le PCM frames,
 *                   text = JSON commands ({"t": "start"}, {"t": "stop"}, ...)
 *   /?role=page     the built-in extension on chatgpt.com: JSON status,
 *                   transcript and reply updates
 *   /?role=ctl      debugging from the Mac through `adb forward tcp:8777
 *                   tcp:8777`: sends commands to the page, sees every message
 *
 * {"t": "reload"} from the glasses or ctl is handled here, not by the page:
 * it reloads chatgpt.com, so it works when the page script itself is stuck.
 *
 * Glasses messages go to the page and page messages to the glasses (and ctl);
 * the broker adds {"t": "peer"} notices when a side connects or leaves.
 */
class Broker internal constructor(
    port: Int,
    private val audio: AudioManager,
    private val access: BtAccess? = null,
    private val checkOnlyStatus: ((ready: Boolean, headset: Boolean?) -> Unit)? = null,
) : WebSocketServer(InetSocketAddress(LOOPBACK, port)) {
    private val roles = ConcurrentHashMap<WebSocket, String>()
    private val launches = ChatLaunches<WebSocket>()
    // Test sockets never enter roles, so they cannot talk to the browser,
    // receive history, cause peer events or inject audio into any turn.
    private val checks = ConcurrentHashMap<WebSocket, WeakReference<PhoneCheck>>()
    private val other = mapOf("glasses" to "page", "page" to "glasses", "ctl" to "page")
    private val live = if (Build.VERSION.SDK_INT >= 31 && access != null && checkOnlyStatus == null)
        BluetoothChat(audio, access) else null
    private data class Pending(
        val scope: String, val launch: String, val headset: Headset?, val nonce: String, val perTurn: Boolean,
    )
    private val pending = ConcurrentHashMap<WebSocket, Pending>()

    fun disableBluetooth() {
        live?.disable()
    }

    // Keep pending clients outside the chat until proof completes. The input
    // offer must precede any peer/history that can enable a recording tap.
    @Synchronized private fun finishProof(conn: WebSocket, request: Pending, response: JSONObject?) {
        if (!pending.remove(conn, request) || !conn.isOpen) return
        val authorized = response != null && response.optString("t") == "bt-proof" &&
            access?.authorize(request.scope, request.launch, request.nonce,
                response.optString("key"), response.optString("proof")) == true
        val offer = authorized && (request.perTurn || request.headset != null)
        if (offer) live?.select(conn, request.headset, request.launch)
        val input = if (!offer) "G2" else if (request.perTurn) "on-tap" else "BT"
        Log.i(MIC_TAG, "plugin paired=$authorized chat=$input")
        join(conn, "glasses", request.launch)
    }

    // Audio of the current turn, from glasses "start" to "stop".
    private var turnStart = 0L
    private var turnFrames = 0
    private var turnBytes = 0L

    init {
        isReuseAddr = true
        connectionLostTimeout = 30
    }

    override fun onStart() {
        checkOnlyStatus?.invoke(true, null)
        Log.i(TAG, "broker listening on 127.0.0.1:$port")
    }

    override fun onOpen(conn: WebSocket, handshake: ClientHandshake) {
        val role = Regex("[?&]role=(\\w+)").find(handshake.resourceDescriptor)?.groupValues?.get(1)
        if (role == null || role !in other || (checkOnlyStatus != null && role != "glasses")) {
            Log.w(TAG, "rejected ${handshake.resourceDescriptor}")
            conn.close(CloseFrame.POLICY_VALIDATION, "unknown role")
            return
        }
        val origin = handshake.getFieldValue("Origin")
        val uri = Uri.parse(handshake.resourceDescriptor)
        val launch = uri.getQueryParameter("launch")?.takeIf { it.matches(Regex("[a-f0-9]{32}")) }
        if (role == "glasses" && Build.VERSION.SDK_INT >= 31) {
            val scope = BtOrigin.scope(origin)
            // The separate one-shot diagnostic stays restricted to loopback.
            val decision = PhoneCheck.sessions.open(launch, uri.getQueryParameter("resume") == "1",
                local = scope == BtOrigin.STOCK)
            when (decision.mode) {
                MicSessions.Mode.CHECK -> {
                    val check = requireNotNull(decision.request)
                    checks[conn] = WeakReference(check)
                    PhoneCheck.report(conn, launch!!, "pending")
                    check.attach(conn, launch)
                    return
                }
                MicSessions.Mode.REJECT -> {
                    if (launch != null) {
                        PhoneCheck.report(conn, launch, "pending")
                        PhoneCheck.report(conn, launch, "blocked")
                    }
                    conn.close(CloseFrame.POLICY_VALIDATION, "check unavailable")
                    return
                }
                MicSessions.Mode.CHAT, MicSessions.Mode.RESUME -> {
                    val start = SystemClock.elapsedRealtime()
                    val resumed = decision.mode == MicSessions.Mode.RESUME
                    // The launch ID preserves the chat but grants no mic rights.
                    // Only the new FaceClaw client can negotiate per-tap fallback.
                    val perTurn = BtOrigin.perTurn(scope, uri.getQueryParameter("route")) && live != null
                    val candidate = if (perTurn || resumed) null else runCatching { Headset.discover(audio) }.getOrNull()
                    if (!resumed) checkOnlyStatus?.invoke(true, candidate != null)
                    if (scope != null && launch != null && uri.getQueryParameter("bt") == "1" && live != null &&
                        access?.canChallenge(scope) == true && (perTurn || (!resumed && (candidate != null || access.pairing)))) {
                        val request = Pending(scope, launch, candidate, BtProof.challenge(), perTurn)
                        Log.i(MIC_TAG, "input challenge resume=$resumed perTurn=$perTurn")
                        pending[conn] = request
                        conn.send(JSONObject().put("t", "bt-challenge").put("launch", launch)
                            .put("nonce", request.nonce).toString())
                        Handler(Looper.getMainLooper()).postDelayed({ finishProof(conn, request, null) }, 5000)
                        return
                    }
                    val chat = if (checkOnlyStatus == null) "G2" else "off"
                    Log.i(MIC_TAG, "launch eligibleBT=${candidate != null} chat=$chat discoveryMs=${SystemClock.elapsedRealtime() - start}")
                }
            }
            if (checkOnlyStatus != null && launch != null) {
                // Passive check. Keep the socket isolated from roles and
                // show the result on the phone only, without a mic request.
                PhoneCheck.report(conn, launch, "standby")
                return
            }
        }
        if (checkOnlyStatus != null) {
            // This install has no browser or G2 dictation, even after the
            // phone's one-shot reservation expires.
            conn.close(CloseFrame.POLICY_VALIDATION, "start a check on the phone first")
            return
        }
        // Only this app's own extension may act as the page: the Firefox
        // prototype's extension dials the same port and would start a second
        // dictation on every glasses command.
        if (role == "page" && origin != Relay.extensionOrigin) {
            Log.w(TAG, "rejected page from $origin (expected ${Relay.extensionOrigin})")
            conn.close(CloseFrame.POLICY_VALIDATION, "not this app's extension")
            return
        }
        join(conn, role, launch)
        Log.i(TAG, "$role connected, origin ${origin.ifEmpty { "-" }}")
    }

    // Serialize role changes with the notices they generate, including BT proof
    // completion. Diagnostic and rejected sockets never enter this lifecycle.
    @Synchronized private fun join(conn: WebSocket, role: String, launch: String?) {
        if (!conn.isOpen) return
        val resumed = role == "glasses" && launches.join(conn, launch)
        roles[conn] = role
        peers(resumed)
    }

    override fun onClose(conn: WebSocket, code: Int, reason: String, remote: Boolean) {
        pending.remove(conn)
        live?.disconnected(conn)
        checks.remove(conn)?.get()?.cancel()
        synchronized(this) {
            val role = roles.remove(conn) ?: return
            Log.i(TAG, "$role disconnected ($code $reason)")
            if (role == "glasses") {
                launches.leave(conn)
                turnEnd()
            }
            peers()
        }
    }

    override fun onMessage(conn: WebSocket, message: ByteBuffer) {
        if (roles[conn] != "glasses" || live?.blocksOtherInput(conn) == true) return
        val pcm = ByteArray(message.remaining()).also { message.get(it) }
        synchronized(this) {
            if (turnStart != 0L) {
                turnFrames++
                turnBytes += pcm.size
            }
        }
        sendTo("page") { it.send(pcm) }
    }

    override fun onMessage(conn: WebSocket, message: String) {
        pending[conn]?.let {
            val proof = if (message.length <= 1024) runCatching { JSONObject(message) }.getOrNull() else null
            finishProof(conn, it, proof)
            return
        }
        checks[conn]?.let {
            if (message.length <= 64 && runCatching { JSONObject(message).optString("t") }.getOrNull() == "bt-end") {
                it.get()?.cancel()
            }
            return
        }
        val role = roles[conn] ?: return
        val obj = try {
            JSONObject(message)
        } catch (e: JSONException) {
            Log.w(TAG, "$role: invalid JSON")
            return
        }
        val t = obj.optString("t")
        if (t.startsWith("bt-")) {
            if (role == "glasses" && t != "bt-proof") {
                val page = roles.entries.singleOrNull { it.value == "page" && it.key.isOpen }?.key
                live?.command(conn, obj, page)
            }
            return
        }
        if (role != "page" && live?.blocksOtherInput(conn) == true && t in listOf("start", "stop", "cancel")) return
        if (role != "page" && live?.recording() == true && t !in listOf("ping", "metric", "get-history")) return
        if (role == "page" && t == "status") live?.pageStatus(conn, obj.optString("s"))
        if (t == "ping") {
            if (role == "glasses" && obj.optBoolean("focus")) {
                Log.i("G2RelayTurn", "glasses focus returned")
                Handler(Looper.getMainLooper()).post { Relay.keepActive() }
            }
            conn.send(JSONObject().put("t", "pong").put("ts", obj.opt("ts")).toString())
            return
        }
        if (t == "reload" && role != "page") {
            Log.i(TAG, "$role asked for a page reload")
            Relay.reloadPage()
            return
        }
        if (role == "glasses" && t == "start") {
            turnEnd()
            synchronized(this) { turnStart = SystemClock.elapsedRealtime() }
        }
        if (role == "glasses" && (t == "stop" || t == "cancel")) turnEnd()
        if (role == "page" && t == "status") Relay.update { it.copy(phase = obj.optString("s")) }
        logTurn(role, t, obj)
        sendTo(other.getValue(role)) { it.send(message) }
        if (role != "ctl") sendTo("ctl") { it.send(message) }
    }

    override fun onError(conn: WebSocket?, ex: Exception) {
        Log.e(TAG, "broker error (${conn?.let { roles[it] } ?: "server"})", ex)
        if (conn == null) {
            if (checkOnlyStatus != null) checkOnlyStatus.invoke(false, null)
            else Relay.update { it.copy(phase = "broker error: ${ex.message}") }
        }
    }

    private fun sendTo(role: String, send: (WebSocket) -> Unit) {
        for ((conn, r) in roles) {
            if (r == role && conn.isOpen) runCatching { send(conn) }
        }
    }

    private fun peers(resumed: Boolean = false) {
        val glasses = roles.containsValue("glasses")
        val page = roles.containsValue("page")
        val peer = JSONObject().put("t", "peer").put("glasses", glasses).put("page", page)
        val notice = peer.toString()
        // Tell the page first, before the HUD can issue get-history. Only the
        // page needs the comparison result. The launch ID stays in the broker.
        val pageNotice = if (resumed) peer.put("sameLaunch", true).toString() else notice
        sendTo("page") { it.send(pageNotice) }
        sendTo("glasses") { it.send(notice) }
        sendTo("ctl") { it.send(notice) }
        Relay.update { it.copy(glasses = glasses, page = page) }
    }

    private fun turnEnd() {
        synchronized(this) {
            if (turnStart == 0L) return
            val wall = (SystemClock.elapsedRealtime() - turnStart) / 1000.0
            Log.i(TAG, "turn audio: $turnFrames frames, ${"%.2f".format(turnBytes / 32000.0)} s over ${"%.2f".format(wall)} s")
            turnStart = 0L
            turnFrames = 0
            turnBytes = 0L
        }
    }

    // Use the logcat timestamp and allowlisted state names only. Prompts,
    // replies, sidebar titles, chat IDs and arbitrary error text stay out.
    private fun logTurn(role: String, type: String, obj: JSONObject) {
        val event = when (type) {
            "start", "stop", "cancel", "refresh", "list-chats", "get-history", "new-chat", "open-chat" -> type
            "history" -> "history turns=" + (obj.optJSONArray("turns")?.length() ?: 0)
            "chats" -> "sidebar count=" + (obj.optJSONArray("chats")?.length() ?: 0)
            "reply" -> if (obj.optBoolean("done")) "reply complete" else return
            "transcript" -> "transcript received"
            "status" -> when (val stage = obj.optString("s")) {
                "listening", "finishing", "transcribing", "sent", "idle" -> stage
                "error" -> when (obj.optString("error")) {
                    "reply still in progress" -> "reply busy"
                    "no reply started", "reply timed out" -> "reply timeout"
                    "No speech detected. Hold to retry." -> "empty transcription"
                    "no transcribe response" -> "transcription timeout"
                    "Transcription failed. Hold to retry." -> "transcription failed"
                    else -> "error"
                }
                else -> return
            }
            else -> return
        }
        Log.i("G2RelayTurn", "$role $event")
    }
}

// Only an exact match with the last departing chat socket can undo its reset.
// A generic resume flag (including one from an older launch) isn't sufficient.
internal class ChatLaunches<T : Any> {
    private val active = mutableMapOf<T, String?>()
    private var departed: String? = null

    fun join(socket: T, launch: String?): Boolean {
        val resumed = active.isEmpty() && launch != null && launch == departed
        active[socket] = launch
        departed = null
        return resumed
    }

    fun leave(socket: T) {
        val launch = active.remove(socket)
        if (active.isEmpty()) departed = launch
    }
}

// Android's InetAddress.getLoopbackAddress() is ::1; the plugin and the
// extension both dial 127.0.0.1.
private const val LOOPBACK = "127.0.0.1"
