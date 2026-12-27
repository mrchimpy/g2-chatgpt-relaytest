package com.g2codeterminal.relay

import org.junit.Assert.*
import org.junit.Test

class BluetoothInputTest {
    @Test fun stockPairingsSurvivePortChangesAndOnlyStockMayUseALegacyPin() {
        val local = BtOrigin.scope("http://127.0.0.1:23610")!!
        assertEquals(BtOrigin.STOCK, local)
        assertEquals(local, BtOrigin.scope("https://localhost:8443"))
        assertTrue(BtOrigin.matchesPin(local, null))
        val host = BtOrigin.scope("https://org.example.myrelay.evenhub.invalid")!!
        assertFalse(BtOrigin.matchesPin(host, null))
        assertFalse(BtOrigin.matchesPin(host, local))
        assertFalse(BtOrigin.matchesPin(local, host))
    }

    @Test fun faceClawBindsTheExactAppOriginAndKeepsDiagnosticsLocal() {
        val host = "https://org.example-2.myrelay.evenhub.invalid"
        val other = BtOrigin.scope("https://org.example-2.different.evenhub.invalid")!!
        assertEquals(host, BtOrigin.scope(host))
        assertTrue(BtOrigin.matchesPin(host, host))
        assertFalse(BtOrigin.matchesPin(other, host))
        val sessions = MicSessions<String>()
        assertTrue(sessions.arm("check"))
        assertEquals(MicSessions.Mode.REJECT, sessions.open("a", false, BtOrigin.scope(host) == BtOrigin.STOCK).mode)
        assertEquals(MicSessions.Mode.CHECK, sessions.open("b", false, true).mode)
    }

    @Test fun onlyInstalledFaceClawHttpsOriginsOrLoopbackCanRequestBluetooth() {
        val host = "org.sample.app.evenhub.invalid"
        for (origin in listOf("", "null", "file:///", "http://$host", "https://evenhub.invalid",
                "https://plugin.evenhub.invalid", "https://org..app.evenhub.invalid",
                "https://$host.example.com", "https://$host:8443", "https://$host/",
                "https://someone@$host", "https://$host@localhost", "https://$host?test",
                "https://127.0.0.1.example.org", "http://localhost.invalid", "https://example.org")) {
            assertNull(origin, BtOrigin.scope(origin))
        }
    }

    // Disposable WebCrypto P-256 test vector. No private key in the repository.
    private val key = "3059301306072a8648ce3d020106082a8648ce3d0301070342000477d992930ada390b9f3a8ebb95b5d24a82754e1be8a36e457a9f8c41131952c6ca67509dd972c1bc894e7bb591121e20a99188fa758f2ba14082f198f914ba50"
    private val signature = "82fcfbecc3870034fa3a670d0ceb3db2db100def00677b7a45065477fba2d8dc7bfe1699394d5d2d033d3f5e0fa697403e8c12dd2aa9f2599ac5104207b7539a"

    @Test fun webCryptoProofIsBoundToThisSocketAndLaunch() {
        val launch = "1".repeat(32)
        val nonce = "2".repeat(48)
        assertTrue(BtProof.valid(launch, nonce, key, signature))
        assertFalse(BtProof.valid("3".repeat(32), nonce, key, signature))
        assertFalse(BtProof.valid(launch, BtProof.challenge(), key, signature))
        assertFalse(BtProof.valid(launch, nonce, key, "0".repeat(128)))
        assertFalse(BtProof.valid(launch, nonce, key.drop(1), signature))
        assertFalse(BtProof.valid(launch, nonce, key, signature.drop(1)))
        assertFalse(BtProof.valid(launch, nonce, key, "x".repeat(128)))
        assertNotEquals(BtProof.challenge(), BtProof.challenge())
    }

    @Test fun liveAudioIsSignedLittleEndianAndHasNoBufferTail() {
        val data = shortArrayOf(0x1234, -1, Short.MIN_VALUE, Short.MAX_VALUE, 777)
        val packet = BtPcm().encode(data, 4)
        data.fill(0)
        assertArrayEquals(byteArrayOf(0x34, 0x12, -1, -1, 0, -128, -1, 127), packet.pcm)
        assertTrue(packet.levels.isEmpty())
    }

    @Test fun energyMatchesPluginAcrossReadBoundariesAndRejectsDcOffset() {
        val encoder = BtPcm()
        val tone = ShortArray(320) { if (it % 2 == 0) -16384 else 16384 }
        assertTrue(encoder.encode(tone, 191).levels.isEmpty())
        val db = encoder.encode(tone.copyOfRange(191, 320), 129).levels.single()
        assertEquals(-6.020599913, db, 0.00001)
        assertEquals(List(10) { -120.0 }, encoder.encode(ShortArray(3200) { 10000 }, 3200).levels)
        assertEquals(1, encoder.encode(tone, 320).levels.size)
    }

    @Test fun audioFromTwoDifferentTurnsCannotCombineIntoOneWindow() {
        assertTrue(BtPcm().encode(ShortArray(310), 310).levels.isEmpty())
        assertTrue(BtPcm().encode(ShortArray(10), 10).levels.isEmpty())
    }
}
