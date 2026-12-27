package com.g2codeterminal.relay

import android.media.AudioDeviceInfo.TYPE_BLE_HEADSET
import android.media.AudioDeviceInfo.TYPE_BLE_SPEAKER
import android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
import android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO
import android.media.AudioDeviceInfo.TYPE_BUILTIN_MIC
import com.g2codeterminal.relay.MicPolicy.Configuration
import com.g2codeterminal.relay.MicPolicy.Port
import com.g2codeterminal.relay.MicPolicy.Mic
import com.g2codeterminal.relay.MicPolicy.Verdict
import com.g2codeterminal.relay.MicSessions.Mode
import org.junit.Assert.*
import org.junit.Test

class MicPolicyTest {
    private val out = Port(9, TYPE_BLUETOOTH_SCO, "earbuds")
    private val input = Port(17, TYPE_BLUETOOTH_SCO, "earbuds")
    private val phone = Port(1, TYPE_BUILTIN_MIC, "")
    private val pair = MicPolicy.select(listOf(out), listOf(phone, input))!!

    @Test fun onlyRecognizedHeadsetPairsAreEligible() {
        for (type in listOf(TYPE_BLUETOOTH_SCO, TYPE_BLE_HEADSET)) {
            val a = out.copy(type = type)
            val b = input.copy(type = type)
            assertEquals(MicPolicy.Pairing(a, b), MicPolicy.select(listOf(a), listOf(b, phone)))
        }
        for (type in listOf(TYPE_BLUETOOTH_A2DP, TYPE_BLE_SPEAKER, TYPE_BUILTIN_MIC)) {
            assertNull(MicPolicy.select(listOf(out.copy(type = type)), listOf(input.copy(type = type))))
        }
        assertNull(MicPolicy.select(emptyList(), listOf(phone)))
        assertNull(MicPolicy.select(listOf(out), listOf(phone)))
        assertNull(MicPolicy.select(listOf(out.copy(type = TYPE_BLUETOOTH_A2DP)), listOf(input)))
    }

    @Test fun noGuessingBetweenHeadsetsOrProfiles() {
        for (other in listOf(input.copy(type = TYPE_BLE_HEADSET), input.copy(address = "other"), input.copy(id = 0))) {
            assertNull(MicPolicy.select(listOf(out), listOf(other)))
        }
        assertNull(MicPolicy.select(listOf(out, out.copy(id = 12)), listOf(input)))
        assertNull(MicPolicy.select(listOf(out), listOf(input, input.copy(id = 5))))
    }

    @Test fun discoveryIsPerTapOnlyForNegotiatedFaceClawClients() {
        val scope = BtOrigin.scope("https://org.example.relay.evenhub.invalid")
        assertTrue(BtOrigin.perTurn(scope, "turn"))
        assertFalse(BtOrigin.perTurn(BtOrigin.STOCK, "turn"))
        assertFalse(BtOrigin.perTurn(null, "turn"))
        assertFalse(BtOrigin.perTurn(scope, null))
        assertFalse(BtOrigin.perTurn(scope, "unknown"))
        val fixed = TurnInput(pair)
        assertEquals(pair, fixed.begin { error("should keep the launch selection") })
        assertFalse(fixed.glasses)
        val live = TurnInput<MicPolicy.Pairing>(null)
        assertFalse(live.glasses)
        var snapshots = 0
        assertNull(live.begin { snapshots++; null })
        assertTrue(live.glasses)
        assertEquals(pair, live.begin { snapshots++; pair })
        assertFalse(live.glasses)
        assertNull(live.begin { snapshots++; null })
        assertTrue(live.glasses)
        assertEquals(3, snapshots)
    }

    @Test fun liveRoutingMatchesCompleteHeadsetsWithoutGuessingBetweenDevices() {
        val extra = out.copy(id = 27, address = "other")
        val otherInput = input.copy(id = 28, address = "other")
        val sinks = listOf(extra, out)
        val sources = listOf(otherInput, phone, input)
        assertEquals(pair, MicPolicy.selectLive(sinks, listOf(input, phone), null))
        assertEquals(pair, MicPolicy.selectLive(listOf(out), sources, phone))
        assertEquals(pair, MicPolicy.selectLive(sinks, sources, out))
        assertEquals(MicPolicy.Pairing(extra, otherInput), MicPolicy.selectLive(sinks, sources, extra))
        assertNull(MicPolicy.selectLive(sinks, sources, null))
        assertNull(MicPolicy.selectLive(sinks, sources, phone))
        assertNull(MicPolicy.selectLive(sinks, listOf(input, input.copy(id = 2)), out))
        assertNull(MicPolicy.selectLive(sinks, listOf(input.copy(address = "")), out))
        assertNull(MicPolicy.selectLive(listOf(out), listOf(otherInput), out))
        assertNull(MicPolicy.selectLive(listOf(out), listOf(phone), out))
    }

    private fun ok(
        output: Port? = out, routed: List<Port> = listOf(input), config: Port? = input,
        mics: List<Mic> = listOf(Mic(input.id, input.type)), silent: Boolean = false,
    ) = MicPolicy.assess(pair, output, routed, mics, Configuration(config, silent), null) == Verdict.READY

    private fun checkInput(
        ms: Long?, config: Configuration? = null, output: Port? = out, routed: List<Port> = listOf(input),
        mics: List<Mic> = listOf(Mic(input.id, input.type)),
    ) = MicPolicy.assess(pair, output, routed, mics, config, ms)

    @Test fun initialMissingConfigurationHasOneBoundedWindow() {
        val ready = Configuration(input, false)
        assertEquals(Verdict.READY, checkInput(0, ready))
        for (ms in listOf(0L, 25L, 300L, 499L)) {
            assertEquals(Verdict.PENDING_CONFIG, checkInput(ms))
            assertEquals(Verdict.READY, checkInput(ms, ready))
        }
        for (ms in listOf(500L, 501L, 8000L)) {
            assertEquals(Verdict.CONFIG_TIMEOUT, checkInput(ms))
            assertEquals(Verdict.CONFIG_TIMEOUT, checkInput(ms, ready))
        }
    }

    @Test fun noRetryWhenAnActiveConfigurationDisappearsOrWaitingIsDisabled() {
        assertEquals(Verdict.READY, checkInput(null, Configuration(input, false)))
        assertEquals(Verdict.CONFIG_MISSING, checkInput(null))
    }

    @Test fun missingConfigurationNeverMasksUnverifiedBluetoothEvidence() {
        assertEquals(Verdict.OUTPUT_MISMATCH, checkInput(0, output = null))
        assertEquals(Verdict.OUTPUT_MISMATCH, checkInput(50, output = out.copy(id = 2)))
        for (routes in listOf(emptyList(), listOf(phone), listOf(input, phone), listOf(input.copy(id = 19)))) {
            assertEquals(Verdict.ROUTE_MISMATCH, checkInput(25, routed = routes))
        }
        val builtIn = Mic(phone.id, phone.type)
        val bt = Mic(input.id, input.type)
        for (mics in listOf(emptyList(), listOf(builtIn), listOf(bt, builtIn), listOf(bt.copy(id = 12)))) {
            assertEquals(Verdict.MIC_MISMATCH, checkInput(75, mics = mics))
        }
    }

    @Test fun existingButInvalidConfigurationAlwaysStopsImmediately() {
        for (device in listOf(null, phone, input.copy(id = 19), input.copy(address = "other"))) {
            assertEquals(Verdict.CONFIG_MISMATCH, checkInput(0, Configuration(device, false)))
        }
        assertEquals(Verdict.CLIENT_SILENCED, checkInput(0, Configuration(input, true)))
    }

    @Test fun allActiveEvidenceMustAgree() {
        assertTrue(ok())
        assertFalse(ok(output = null))
        assertFalse(ok(output = out.copy(id = 11)))
        assertFalse(ok(routed = emptyList()))
        assertFalse(ok(config = null))
        assertFalse(ok(mics = emptyList()))
        assertFalse(ok(silent = true))
    }

    @Test fun builtInOrMultipleInputsAlwaysAbort() {
        assertFalse(ok(routed = listOf(phone)))
        assertFalse(ok(routed = listOf(input, phone)))
        assertFalse(ok(config = phone))
        assertFalse(ok(mics = listOf(Mic(phone.id, phone.type))))
        assertFalse(ok(mics = listOf(Mic(input.id, phone.type))))
        assertFalse(ok(mics = listOf(Mic(input.id, input.type), Mic(phone.id, phone.type))))
        assertFalse(ok(routed = listOf(input.copy(id = 44))))
        assertFalse(ok(config = input.copy(address = "other")))
        assertFalse(ok(routed = listOf(input.copy(type = TYPE_BUILTIN_MIC))))
    }

    @Test fun aReconnectIsDistinctFromAFreshLaunch() {
        val sessions = MicSessions<Any>()
        assertEquals(Mode.CHAT, sessions.open("a", false, true).mode)
        assertEquals(Mode.RESUME, sessions.open("a", false, true).mode)
        assertEquals(Mode.RESUME, sessions.open("a", true, true).mode)
        assertEquals(Mode.CHAT, sessions.open("b", false, true).mode)
        assertEquals(Mode.CHAT, sessions.open(null, false, true).mode)
        assertEquals(Mode.RESUME, MicSessions<Any>().open("a", true, true).mode)
    }

    @Test fun onePhoneActionCanOnlyReserveOneFreshLocalInstance() {
        val sessions = MicSessions<Any>()
        val ticket = Any()
        assertTrue(sessions.arm(ticket))
        assertFalse(sessions.arm(Any()))
        assertEquals(Mode.REJECT, sessions.open(null, false, true).mode)
        assertEquals(Mode.REJECT, sessions.open("old", true, true).mode)
        assertEquals(Mode.REJECT, sessions.open("foreign", false, false).mode)
        val check = sessions.open("x", false, true)
        assertEquals(Mode.CHECK, check.mode)
        assertSame(ticket, check.request)
        sessions.release(Any())
        assertEquals(Mode.REJECT, sessions.open("y", false, true).mode)
        sessions.release(ticket)
        assertEquals(Mode.REJECT, sessions.open("x", true, true).mode)
        assertEquals(Mode.REJECT, sessions.open("y", true, true).mode)
        assertEquals(Mode.CHAT, sessions.open("fresh", false, true).mode)
    }

    @Test fun disarmingBeforeLaunchCannotStartCapture() {
        val sessions = MicSessions<Any>()
        val arm = Any()
        sessions.arm(arm)
        sessions.release(arm)
        val decision = sessions.open("a", false, true)
        assertEquals(Mode.CHAT, decision.mode)
        assertNull(decision.request)
    }
}
