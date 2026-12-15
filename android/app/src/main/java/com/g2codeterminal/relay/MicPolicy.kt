package com.g2codeterminal.relay

/**
 * Reserve exactly one fresh plugin instance for a phone-initiated check.
 * The launch ID only distinguishes reconnects. It grants no recording rights.
 * Never turn a test connection back into a ChatGPT connection.
 */
internal class MicSessions<T : Any> {
    enum class Mode { CHAT, RESUME, CHECK, REJECT }
    data class Decision<T>(val mode: Mode, val request: T? = null)

    private var armed: T? = null
    private var claimed = false
    private val seen = linkedMapOf<String, Mode>()

    @Synchronized fun arm(ticket: T): Boolean {
        if (armed != null) return false
        armed = ticket
        claimed = false
        return true
    }

    @Synchronized fun release(ticket: T) {
        if (armed === ticket) armed = null
    }

    @Synchronized fun open(launch: String?, resume: Boolean, local: Boolean): Decision<T> {
        val ticket = armed
        val previous = seen[launch]
        if (previous == Mode.CHECK || previous == Mode.REJECT) return Decision(Mode.REJECT)
        if (resume || previous == Mode.CHAT) {
            // Even after a service restart, a retry must not consume a pending test.
            return Decision(if (ticket == null) Mode.RESUME else Mode.REJECT)
        }
        if (launch == null) return Decision(if (ticket == null) Mode.CHAT else Mode.REJECT)
        val mode = when {
            ticket == null -> Mode.CHAT
            !local || claimed -> Mode.REJECT
            else -> Mode.CHECK
        }
        if (seen.size >= 32) seen.remove(seen.keys.first())
        seen[launch] = mode
        if (mode == Mode.CHECK) {
            claimed = true
            return Decision(mode, ticket)
        }
        return Decision(mode)
    }
}

// Pure policy kept separate from the Android audio callbacks for hardware-free tests.
internal object MicPolicy {
    data class Port(val id: Int, val type: Int, val address: String)
    data class Mic(val id: Int, val type: Int)
    data class Pairing(val sink: Port, val source: Port)
    data class Configuration(val input: Port?, val silenced: Boolean)

    const val CONFIG_WINDOW_MS = 500L
    enum class Verdict {
        READY, PENDING_CONFIG, CONFIG_TIMEOUT, CONFIG_MISSING, CONFIG_MISMATCH,
        OUTPUT_MISMATCH, ROUTE_MISMATCH, MIC_MISMATCH, CLIENT_SILENCED,
    }

    // SCO and LE headsets only. A2DP playback is not evidence of an input.
    fun headset(type: Int) = type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
        type == android.media.AudioDeviceInfo.TYPE_BLE_HEADSET

    fun select(outputs: List<Port>, inputs: List<Port>): Pairing? {
        val sink = outputs.singleOrNull { headset(it.type) } ?: return null
        val source = inputs.singleOrNull { headset(it.type) } ?: return null
        if (sink.type != source.type || sink.id <= 0 || source.id <= 0) return null
        // Android may redact both addresses. In that case require one
        // unambiguous same-profile pair and explicit phone confirmation.
        if (!sink.address.equals(source.address, ignoreCase = true)) return null
        return Pairing(sink, source)
    }

    // Pass startupMs only on the isolated meter before its first verification.
    // A present configuration with no device is a mismatch, never a reason to wait.
    fun assess(
        pair: Pairing, output: Port?, routed: List<Port>, activeMics: List<Mic>,
        config: Configuration?, startupMs: Long?,
    ): Verdict = when {
        output != pair.sink -> Verdict.OUTPUT_MISMATCH
        !headset(pair.source.type) || routed.singleOrNull() != pair.source -> Verdict.ROUTE_MISMATCH
        activeMics.isEmpty() || activeMics.any { it.id != pair.source.id || it.type != pair.source.type } ->
            Verdict.MIC_MISMATCH
        config?.silenced == true -> Verdict.CLIENT_SILENCED
        config != null && config.input != pair.source -> Verdict.CONFIG_MISMATCH
        startupMs != null && startupMs >= CONFIG_WINDOW_MS -> Verdict.CONFIG_TIMEOUT
        config != null -> Verdict.READY
        startupMs != null -> Verdict.PENDING_CONFIG
        else -> Verdict.CONFIG_MISSING
    }
}
