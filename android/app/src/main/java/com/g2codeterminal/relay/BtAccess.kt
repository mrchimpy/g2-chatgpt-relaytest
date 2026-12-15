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

    @Synchronized fun authorize(launch: String, challenge: String, key: String, proof: String): Boolean {
        if (!enabled || !BtProof.valid(launch, challenge, key, proof)) return false
        val pinned = prefs.getString("pluginKey", null)
        if (pinned != null) return pinned == key
        if (!pairing) return false
        pairUntil = 0
        prefs.edit().putString("pluginKey", key).apply()
        Relay.update { it.copy(bluetooth = "on") }
        return true
    }

    @Synchronized fun disable(forget: Boolean) {
        enabled = false
        pairUntil = 0
        if (forget) prefs.edit().remove("pluginKey").apply()
        Relay.update { it.copy(bluetooth = "off", recordingBt = false) }
    }
}
