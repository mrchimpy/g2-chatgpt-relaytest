package com.g2codeterminal.relay

import android.content.SharedPreferences
import android.os.SystemClock
import java.math.BigInteger
import java.security.KeyFactory
import java.security.SecureRandom
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

/** A fresh signature binds the launch ID to this connection. The plugin keeps
 * the private key in its own Even Hub storage. Only a public key is pinned here. */
internal object BtProof {
    private val random = SecureRandom()
    fun challenge(): String = ByteArray(24).also(random::nextBytes).joinToString("") { "%02x".format(it) }

    private fun decode(s: String, length: Int): ByteArray {
        require(s.length == 2 * length && s.all { it in '0'..'9' || it in 'a'..'f' })
        return ByteArray(length) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    }

    fun valid(launch: String, nonce: String, key: String, proof: String): Boolean = runCatching {
        val publicKey = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(decode(key, 91)))
        val raw = decode(proof, 64)
        // WebCrypto emits two fixed-width integers. Android expects ASN.1 DER.
        fun integer(offset: Int): ByteArray {
            val n = BigInteger(1, raw.copyOfRange(offset, offset + 32)).toByteArray()
            return byteArrayOf(2, n.size.toByte()) + n
        }
        val rs = integer(0) + integer(32)
        val verifier = Signature.getInstance("SHA256withECDSA")
        verifier.initVerify(publicKey)
        verifier.update("g2-bt-v1|$launch|$nonce".toByteArray(Charsets.UTF_8))
        verifier.verify(byteArrayOf(0x30, rs.size.toByte()) + rs)
    }.getOrDefault(false)
}

// Stock changes its loopback port between launches. FaceClaw serves an
// installed EHPK from a stable HTTPS origin derived from its package ID.
// An origin only selects a pairing scope. Every launch still needs proof.
internal object BtOrigin {
    const val STOCK = "loopback"
    private val stock = Regex("""https?://(127[.]0[.]0[.]1|localhost)(:[0-9]+)?""")
    private val faceClaw = Regex("""https://(?:[a-z][a-z0-9-]{0,62}[.]){2,}evenhub[.]invalid""")

    fun scope(origin: String): String? = when {
        stock.matches(origin) -> STOCK
        origin.length <= "https://".length + 253 && faceClaw.matches(origin) -> origin
        else -> null
    }

    // Stock, legacy clients and unrecognized origins keep launch-only routing.
    fun perTurn(scope: String?, route: String?) = scope != null && scope != STOCK && route == "turn"

    // A saved key without a scope predates FaceClaw support.
    fun matchesPin(scope: String, storedScope: String?) = scope == (storedScope ?: STOCK)
}

internal class BtAccess(private val prefs: SharedPreferences) {
    @Volatile var enabled = false
        private set
    @Volatile private var pairUntil = 0L
    val paired get() = prefs.contains("pluginKey")
    val pairing get() = enabled && !paired && SystemClock.elapsedRealtime() < pairUntil

    // Only called by the service after its microphone foreground promotion.
    @Synchronized fun enable(pair: Boolean) {
        if (pair) pairUntil = SystemClock.elapsedRealtime() + 90_000
        enabled = true
        Relay.update { it.copy(bluetooth = if (paired) "on" else "pairing") }
    }

    @Synchronized fun canChallenge(scope: String): Boolean = enabled &&
        (if (paired) BtOrigin.matchesPin(scope, prefs.getString("pluginScope", null)) else pairing)

    @Synchronized fun authorize(scope: String, launch: String, challenge: String, key: String, proof: String): Boolean {
        if (!canChallenge(scope) || !BtProof.valid(launch, challenge, key, proof)) return false
        val pinned = prefs.getString("pluginKey", null)
        if (pinned != null) return pinned == key
        if (!pairing) return false
        pairUntil = 0
        prefs.edit().putString("pluginKey", key).putString("pluginScope", scope).apply()
        Relay.update { it.copy(bluetooth = "on") }
        return true
    }

    @Synchronized fun disable(forget: Boolean) {
        enabled = false
        pairUntil = 0
        if (forget) prefs.edit().remove("pluginKey").remove("pluginScope").apply()
        Relay.update { it.copy(bluetooth = "off", recordingBt = false) }
    }
}
