package com.camcue.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 지연 흡수 · 섞기 — 20ms 마다 꺼내는 재생 스레드를 시간으로 흉내 */
class JitterMixerTest {
    private val n = IcProtocol.FRAME_SAMPLES
    /** 조각 내용 = 일련번호+1 (어느 조각이 재생됐는지 알아보기 위해) */
    private fun frame(seq: Int, v: Int = seq + 1) = ShortArray(n) { v.toShort() }
    private val out = ShortArray(n)

    /** now 에 한 조각 꺼냄 → 재생된 값(무음이면 0) */
    private fun JitterMixer.play(now: Long): Int {
        pull(out, now)
        return out[0].toInt()
    }

    @Test
    fun steadyStreamStartsAfterMinimumDelayInOrder() {
        val m = JitterMixer()
        val played = mutableListOf<Pair<Long, Int>>()
        for (k in 0 until 40) {
            val t = k * 20L
            if (k < 30) m.push(7, k, if (k == 0) IcProtocol.FLAG_START else 0, frame(k), t)
            val v = m.play(t)
            if (v != 0) played += t to v
        }
        assertEquals(60L, played.first().first) // 60ms 모았다가 시작
        assertEquals((1..30).toList(), played.map { it.second }) // 빠짐·순서 바뀜 없음
        assertEquals(0, m.late)
        assertEquals(0, m.dropped)
        assertEquals(60, m.delayMs)
    }

    @Test
    fun lostFrameBecomesOneSilentSlot() {
        val m = JitterMixer()
        val played = mutableListOf<Int>()
        for (k in 0 until 30) {
            val t = k * 20L
            if (k < 20 && k != 8) m.push(1, k, 0, frame(k), t)
            played += m.play(t)
        }
        val audible = played.dropWhile { it == 0 }.takeWhile { true }
        // 1..8, 무음 1칸, 10..20
        assertEquals((1..8).toList() + listOf(0) + (10..20).toList(), audible.take(20))
        assertEquals(0, m.late)
    }

    @Test
    fun lateBurstRaisesDelayOnce() {
        val m = JitterMixer()
        var t = 0L
        for (k in 0 until 10) {
            m.push(1, k, 0, frame(k), t)
            m.play(t)
            t += 20
        }
        // 와이파이가 120ms 멈춤 → 재생할 게 떨어짐
        repeat(6) {
            m.play(t)
            t += 20
        }
        // 밀린 조각이 한꺼번에 도착
        for (k in 10 until 16) m.push(1, k, 0, frame(k), t)
        assertEquals(1, m.late)
        assertEquals(80, m.delayMs)
        // 늘린 지연(80ms) 뒤에 이어서 재생, 순서 유지
        val played = mutableListOf<Int>()
        repeat(12) {
            val v = m.play(t)
            if (v != 0) played += v
            t += 20
        }
        assertEquals((11..16).toList(), played)
    }

    @Test
    fun tooMuchBufferedIsTrimmed() {
        val m = JitterMixer()
        var t = 0L
        for (k in 0 until 5) {
            m.push(1, k, 0, frame(k), t)
            m.play(t)
            t += 20
        }
        // 30조각(600ms)이 한꺼번에 옴 → 지연 흡수(60ms)+100ms 를 넘는 부분은 버림
        for (k in 5 until 35) m.push(1, k, 0, frame(k), t)
        assertTrue("버린 조각 ${m.dropped}", m.dropped >= 20)
        val played = mutableListOf<Int>()
        repeat(10) {
            val v = m.play(t)
            if (v != 0) played += v
            t += 20
        }
        assertEquals(35, played.last()) // 가장 최근 조각까지 짧은 시간 안에 따라잡음
        assertTrue(played.size <= 6)
    }

    @Test
    fun newSpurtWithStartFlagIsNotLate() {
        val m = JitterMixer()
        var t = 0L
        for (k in 0 until 10) {
            m.push(1, k, if (k == 0) IcProtocol.FLAG_START else 0, frame(k), t)
            m.play(t)
            t += 20
        }
        repeat(10) {
            m.play(t)
            t += 20
        } // 200ms 쉼 (0.4초보다 짧음) — 일련번호는 이어짐
        m.push(1, 10, IcProtocol.FLAG_START, frame(10), t)
        assertEquals(0, m.late)
        assertEquals(60, m.delayMs)
        // 시작 표시가 없으면 늦음으로 본다 (그래서 시작 표시가 필요)
        val m2 = JitterMixer()
        t = 0
        for (k in 0 until 10) {
            m2.push(1, k, 0, frame(k), t)
            m2.play(t)
            t += 20
        }
        repeat(10) {
            m2.play(t)
            t += 20
        }
        m2.push(1, 10, 0, frame(10), t)
        assertEquals(1, m2.late)
    }

    @Test
    fun quickRepressKeepsTailOfPreviousSpurt() {
        val m = JitterMixer()
        val played = mutableListOf<Int>()
        var t = 0L
        // 0~9 말하고 바로 다시 누름(10~19, 시작 표시) — 앞 말 끝(지연 흡수 중인 조각)을 버리지 않음
        for (k in 0 until 20) {
            m.push(1, k, if (k == 0 || k == 10) IcProtocol.FLAG_START else 0, frame(k), t)
            val v = m.play(t)
            if (v != 0) played += v
            t += 20
        }
        repeat(6) {
            val v = m.play(t)
            if (v != 0) played += v
            t += 20
        }
        assertEquals((1..20).toList(), played)
        assertEquals(0, m.late)
    }

    @Test
    fun mixesSourcesAndClips() {
        val m = JitterMixer()
        m.push(1, 0, IcProtocol.FLAG_START, frame(0, 20000), 0)
        m.push(2, 0, IcProtocol.FLAG_START, frame(0, 20000), 0)
        m.push(3, 0, IcProtocol.FLAG_START, frame(0, 100), 0)
        m.push(4, 0, IcProtocol.FLAG_START, frame(0, 200), 0)
        m.pull(out, 60)
        assertEquals(Short.MAX_VALUE, out[0]) // 20000+20000+… → 잘림
        val m2 = JitterMixer()
        m2.push(3, 0, IcProtocol.FLAG_START, frame(0, 100), 0)
        m2.push(4, 0, IcProtocol.FLAG_START, frame(0, -300), 0)
        m2.pull(out, 60)
        assertEquals(-200, out[0].toInt())
        // 이어폰 없음(gain 0) → 무음
        val m3 = JitterMixer()
        m3.push(3, 0, IcProtocol.FLAG_START, frame(0, 1000), 0)
        assertFalse(m3.pull(out, 60, 0f))
        assertEquals(0, out[0].toInt())
    }

    @Test
    fun hearingListAndPrivateFlag() {
        val m = JitterMixer()
        m.push(5, 0, IcProtocol.FLAG_START or IcProtocol.FLAG_PRIVATE, frame(0), 1000)
        m.push(2, 0, IcProtocol.FLAG_START, frame(0), 1100)
        assertEquals(listOf(2L, 5L), m.hearing(1200))
        assertTrue(m.hearingPrivate(1200))
        assertEquals(listOf(2L), m.hearing(1350)) // 5 는 0.3초 지남
        assertFalse(m.hearingPrivate(1350))
        assertEquals(emptyList<Long>(), m.hearing(2000))
    }

    @Test
    fun delayRelaxesAfterQuietPeriod() {
        val m = JitterMixer()
        var t = 0L
        for (k in 0 until 5) {
            m.push(1, k, 0, frame(k), t)
            m.play(t)
            t += 20
        }
        repeat(6) {
            m.play(t)
            t += 20
        }
        m.push(1, 5, 0, frame(5), t) // 늦음 → 80ms
        assertEquals(80, m.delayMs)
        m.play(t + 9_000)
        assertEquals(80, m.delayMs)
        m.play(t + 10_100)
        assertEquals(70, m.delayMs)
        m.play(t + 20_300)
        assertEquals(60, m.delayMs)
        m.play(t + 40_000)
        assertEquals(60, m.delayMs) // 최소
    }
}
