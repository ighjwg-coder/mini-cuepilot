package com.camcue.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sin

/** 48k · 44.1k 마이크 → 16 kHz 20ms 조각 */
class DownsamplerTest {
    /** rate 로 1초 동안 freq 사인파(진폭 10000)를 20ms 블록으로 넣고 → 나온 조각들 */
    private fun run(rate: Int, freq: Double): List<ShortArray> {
        val d = Downsampler(rate)
        val frames = mutableListOf<ShortArray>()
        val block = rate / 50
        val buf = ShortArray(block)
        var i = 0
        repeat(50) {
            for (k in 0 until block) {
                buf[k] = (10000 * sin(2 * PI * freq * i / rate)).roundToInt().toShort()
                i++
            }
            d.process(buf, block) { frames += it.copyOf() }
        }
        return frames
    }

    /** 앞쪽(필터가 자리 잡는 시간) 빼고 최대 진폭 */
    private fun peak(frames: List<ShortArray>) = frames.drop(5).maxOf { f -> f.maxOf { abs(it.toInt()) } }

    @Test
    fun frameCountMatchesRealTime() {
        assertEquals(IcProtocol.FRAME_SAMPLES, run(48_000, 440.0).first().size)
        // 1초 = 16000 샘플 = 50조각 (마지막 1조각은 다음 블록에서 채워질 수 있음)
        assertTrue(run(48_000, 440.0).size in 49..50)
        assertTrue(run(44_100, 440.0).size in 49..50)
    }

    @Test
    fun speechBandPasses() {
        val p48 = peak(run(48_000, 1000.0))
        val p44 = peak(run(44_100, 1000.0))
        assertTrue("48k 1kHz 진폭 $p48", p48 in 9300..10300)
        assertTrue("44.1k 1kHz 진폭 $p44", p44 in 9300..10300)
    }

    @Test
    fun aboveNyquistIsAttenuated() {
        // 16 kHz 로 낮추면 8 kHz 위는 접혀 들어옴 → 저역 통과로 크게 줄여야 함
        val p = peak(run(48_000, 11_000.0))
        assertTrue("11kHz 남은 진폭 $p", p < 1500)
    }
}
