package com.g2codeterminal.relay

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatLaunchesTest {
    private val sessions = ChatLaunches<Int>()

    @Test fun onlySameLaunchCanResume() {
        assertFalse(sessions.join(1, "A"))
        sessions.leave(1)
        assertTrue(sessions.join(2, "A"))
        sessions.leave(2)
        assertFalse(sessions.join(3, "B"))
        sessions.leave(3)
        assertFalse(sessions.join(4, "A"))
    }

    @Test fun unknownLaunchNeverClaimsEarlierSession() {
        assertFalse(sessions.join(1, null))
        sessions.leave(1)
        assertFalse(sessions.join(2, null))
        sessions.leave(2)
        assertFalse(sessions.join(3, "C"))
    }

    @Test fun lastOfOverlappingSocketsOwnsTheReconnect() {
        sessions.join(1, "A")
        sessions.join(2, "B")
        sessions.leave(2)
        sessions.leave(1)
        assertTrue(sessions.join(3, "A"))
        sessions.join(4, "B")
        sessions.leave(3)
        sessions.leave(4)
        assertFalse(sessions.join(5, "A"))
    }
}
