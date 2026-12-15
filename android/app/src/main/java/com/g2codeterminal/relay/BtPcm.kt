package com.g2codeterminal.relay

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.log10

/** Same 16 kHz mono s16le format as G2. The plugin only needs the energy
 * of each 20 ms window for its existing silence detector. */
internal class BtPcm {
    private var count = 0
    private var sum = 0.0
    private var squares = 0.0

    data class Packet(val pcm: ByteArray, val levels: List<Double>)

    fun encode(samples: ShortArray, n: Int): Packet {
        require(n in 1..samples.size)
        val pcm = ByteBuffer.allocate(2 * n).order(ByteOrder.LITTLE_ENDIAN)
        pcm.asShortBuffer().put(samples, 0, n)
        val levels = ArrayList<Double>()
        for (i in 0 until n) {
            val x = samples[i] / 32768.0
            sum += x
            squares += x * x
            if (++count == 320) {
                val mean = sum / count
                levels.add(10 * log10((squares / count - mean * mean).coerceAtLeast(1e-12)))
                count = 0
                sum = 0.0
                squares = 0.0
            }
        }
        return Packet(pcm.array(), levels)
    }
}
