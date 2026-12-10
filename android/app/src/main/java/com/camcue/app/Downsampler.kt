package com.camcue.app

/**
 * 마이크를 16 kHz 로 못 여는 폰(48k · 44.1k 만 되는 경우)용: 16 kHz 20ms 조각으로 바꿈.
 * 저역 통과(4차 버터워스, 6.5 kHz — 접힘 잡음 방지) → 선형 보간으로 간격 맞춤 → 320 샘플씩 묶어 내보냄.
 * 말소리 인터컴 용도라 이 정도로 충분 (음악 품질 아님). 안드로이드 클래스를 쓰지 않는다 (JVM 단위 시험).
 */
class Downsampler(private val inRate: Int, private val outRate: Int = IcProtocol.SAMPLE_RATE, private val frame: Int = IcProtocol.FRAME_SAMPLES) {
    private class Biquad(fs: Double, f0: Double, q: Double) {
        private val b0: Double
        private val b1: Double
        private val b2: Double
        private val a1: Double
        private val a2: Double
        private var x1 = 0.0
        private var x2 = 0.0
        private var y1 = 0.0
        private var y2 = 0.0

        init {
            // RBJ 저역 통과
            val w0 = 2 * Math.PI * f0 / fs
            val alpha = Math.sin(w0) / (2 * q)
            val cos = Math.cos(w0)
            val a0 = 1 + alpha
            b0 = (1 - cos) / 2 / a0
            b1 = (1 - cos) / a0
            b2 = (1 - cos) / 2 / a0
            a1 = -2 * cos / a0
            a2 = (1 - alpha) / a0
        }

        fun run(x: Double): Double {
            val y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            x2 = x1
            x1 = x
            y2 = y1
            y1 = y
            return y
        }
    }

    private val lp1 = Biquad(inRate.toDouble(), CUTOFF_HZ, 0.5412)
    private val lp2 = Biquad(inRate.toDouble(), CUTOFF_HZ, 1.3066)
    /** 출력 한 샘플마다 입력에서 건너뛰는 양 */
    private val step = inRate.toDouble() / outRate
    /** 다음 출력 샘플 위치 (buf 기준: 0 = 앞 블록의 마지막 샘플) */
    private var pos = 1.0
    private var prev = 0.0
    private var buf = DoubleArray(0)
    private val pending = ShortArray(frame)
    private var pendingCount = 0

    companion object {
        const val CUTOFF_HZ = 6500.0
    }

    /** 입력 블록을 넣고, 완성된 320 샘플 조각마다 onFrame 호출 (같은 배열을 다시 씀 — 바로 쓰거나 복사할 것) */
    fun process(input: ShortArray, n: Int, onFrame: (ShortArray) -> Unit) {
        if (buf.size < n + 1) buf = DoubleArray(n + 1)
        buf[0] = prev
        for (i in 0 until n) buf[i + 1] = lp2.run(lp1.run(input[i].toDouble()))
        var p = pos
        while (p < n) {
            val i = p.toInt()
            val frac = p - i
            pending[pendingCount++] = clamp(buf[i] + (buf[i + 1] - buf[i]) * frac)
            if (pendingCount == frame) {
                onFrame(pending)
                pendingCount = 0
            }
            p += step
        }
        pos = p - n
        prev = buf[n]
    }

    private fun clamp(v: Double): Short = when {
        v > Short.MAX_VALUE -> Short.MAX_VALUE
        v < Short.MIN_VALUE -> Short.MIN_VALUE
        else -> Math.round(v).toShort()
    }
}
