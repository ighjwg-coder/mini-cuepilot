package com.camcue.app

/**
 * 받은 소리의 지연 흡수 + 섞기 (보낸 사람마다 따로). 웹(web/src/lib/intercom.ts)과 같은 규칙:
 *  - 말 시작(시작 표시 또는 0.4초 넘게 끊김) 뒤 delayMs 만큼 모았다가 재생 시작
 *  - 재생할 조각이 다 떨어졌는데 같은 말이 이어서 오면 = 늦게 옴 → 지연 흡수 +20ms (최대 240ms) 후 다시 맞춤
 *  - 쌓인 양이 delayMs + 100ms 를 넘으면 오래된 조각을 버려 지연을 줄임
 *  - 10초 동안 늦은 조각이 없으면 지연 흡수를 10ms 씩 줄임 (최소 60ms)
 *  - 중간에 잃어버린 조각 자리는 무음
 * 재생 스레드가 20ms 마다 pull() 로 한 조각을 꺼내 간다. 시간(now)은 밀리초, 밖에서 넣어 준다 (시험용).
 * 안드로이드 클래스를 쓰지 않는다 (JVM 단위 시험).
 */
class JitterMixer(private val frameSamples: Int = IcProtocol.FRAME_SAMPLES) {
    companion object {
        const val DELAY_MIN_MS = 60
        const val DELAY_MAX_MS = 240
        const val DELAY_UP_MS = 20
        const val DELAY_DOWN_MS = 10
        const val DELAY_EXCESS_MS = 100
        const val SPURT_GAP_MS = 400L
        const val HEARING_MS = 300L
        const val RELAX_MS = 10_000L
        const val FORGET_MS = 60_000L
        /** 보낸 사람마다 담아 두는 조각 수 (1.28초) — 일련번호 차이가 이보다 크면 새로 시작 */
        private const val SLOTS = 64
        private const val FRAME_MS = IcProtocol.FRAME_MS
    }

    private class Source {
        val frames = arrayOfNulls<ShortArray>(SLOTS)
        val seqs = IntArray(SLOTS) { -1 }
        /** 다음에 재생할 일련번호 */
        var playSeq = 0
        /** 받은 것 중 가장 뒤 일련번호 */
        var newestSeq = 0
        var playing = false
        /** 재생 시작 시각 (playing=false 일 때) */
        var startAt = 0L
        /** 재생 중 조각이 다 떨어짐 → 다음 조각이 오면 늦음으로 본다 */
        var starved = false
        var lastRx = 0L
        var priv = false
        /** 앞 말 끝에 새 말을 이어 붙임 → 그 사이 한 번 떨어지는 건 늦음으로 치지 않음 */
        var lenient = false

        fun reset(seq: Int, startAt: Long) {
            frames.fill(null)
            seqs.fill(-1)
            playSeq = seq
            newestSeq = seq
            playing = false
            starved = false
            lenient = false
            this.startAt = startAt
        }

        fun put(seq: Int, pcm: ShortArray) {
            val i = seq and (SLOTS - 1)
            frames[i] = pcm
            seqs[i] = seq
        }

        fun take(seq: Int): ShortArray? {
            val i = seq and (SLOTS - 1)
            if (seqs[i] != seq) return null
            val f = frames[i]
            frames[i] = null
            seqs[i] = -1
            return f
        }

        /** playSeq 부터 newestSeq 까지 남은 조각 수 (재생 대기 길이) */
        fun buffered(): Int = if (IcProtocol.seqAfter(playSeq, newestSeq)) 0 else ((newestSeq - playSeq) and 0xffff) + 1
    }

    private val sources = HashMap<Long, Source>()
    private val acc = IntArray(frameSamples)

    var delayMs = DELAY_MIN_MS
        private set
    private var lastLate = 0L

    // 통계 (화면 표시·시험)
    var received = 0
        private set
    var late = 0
        private set
    var dropped = 0
        private set

    /** 받은 조각 넣기 (네트워크 스레드) */
    @Synchronized
    fun push(src: Long, seq: Int, aux: Int, pcm: ShortArray, now: Long) {
        received++
        val start = (aux and IcProtocol.FLAG_START) != 0
        val s = sources[src] ?: Source().also {
            sources[src] = it
            it.reset(seq, now + delayMs)
            it.lastRx = now
        }
        when {
            // 새로 말하기 시작(0.4초 넘게 끊김): 지연 흡수만큼 모았다가 재생
            now - s.lastRx > SPURT_GAP_MS -> s.reset(seq, now + delayMs)
            start -> {
                // 말 시작 표시. 앞 말의 끝이 아직 재생 대기 중이고 번호가 이어지면 이어 붙임 (앞 말 끝을 버리지 않게)
                if (s.playing && s.buffered() > 0 && seq == ((s.newestSeq + 1) and 0xffff)) s.lenient = true
                else s.reset(seq, now + delayMs)
            }
            s.starved -> {
                if (IcProtocol.seqAfter(s.playSeq, seq)) return // 이미 지나간 조각
                // 재생할 게 떨어진 뒤 같은 말이 이어서 옴 = 늦게 옴 → 지연 흡수를 늘리고 다시 맞춤
                if (!s.lenient) raiseDelay(now)
                s.reset(seq, now + delayMs)
            }
            // 이미 재생한(또는 무음으로 넘긴) 자리 — 늦게 온·중복 조각
            IcProtocol.seqAfter(s.playSeq, seq) -> return
            // 크게 끊겼다가 다시 옴 → 새로 맞춤
            ((seq - s.playSeq) and 0xffff) >= SLOTS -> s.reset(seq, now + delayMs)
        }
        s.lastRx = now
        s.priv = (aux and IcProtocol.FLAG_PRIVATE) != 0
        s.put(seq, pcm)
        if (IcProtocol.seqAfter(seq, s.newestSeq)) s.newestSeq = seq
        // 한꺼번에 몰려 와 너무 쌓임 → 오래된 조각을 버려 지연을 줄임
        val limit = (delayMs + DELAY_EXCESS_MS) / FRAME_MS
        val keep = maxOf(1, delayMs / FRAME_MS)
        if (s.playing && s.buffered() > limit) {
            while (s.buffered() > keep) {
                if (s.take(s.playSeq) != null) dropped++
                s.playSeq = (s.playSeq + 1) and 0xffff
            }
        }
    }

    /**
     * 한 조각(frameSamples) 섞어 out 에 씀 (재생 스레드). gain 0 = 무음(이어폰 없음).
     * 실제로 소리가 섞였으면 true.
     */
    @Synchronized
    fun pull(out: ShortArray, now: Long, gain: Float = 1f): Boolean {
        relax(now)
        acc.fill(0)
        var mixed = false
        val it = sources.values.iterator()
        while (it.hasNext()) {
            val s = it.next()
            if (now - s.lastRx > FORGET_MS) {
                it.remove()
                continue
            }
            if (!s.playing) {
                if (s.starved || s.buffered() == 0 || now < s.startAt) continue
                s.playing = true
            }
            if (s.buffered() == 0) {
                // 다 떨어짐: 말이 끝났거나(0.4초 안에 안 오면) 늦는 중
                s.playing = false
                s.starved = now - s.lastRx <= SPURT_GAP_MS
                continue
            }
            val f = s.take(s.playSeq)
            s.playSeq = (s.playSeq + 1) and 0xffff
            if (f != null) {
                val n = minOf(f.size, frameSamples)
                for (i in 0 until n) acc[i] += f[i].toInt()
                mixed = true
            }
            // f == null: 잃어버린 조각 → 그 자리는 무음
        }
        for (i in 0 until frameSamples) {
            val v = (acc[i] * gain).toInt()
            out[i] = when {
                v > Short.MAX_VALUE -> Short.MAX_VALUE
                v < Short.MIN_VALUE -> Short.MIN_VALUE
                else -> v.toShort()
            }
        }
        return mixed && gain > 0f
    }

    /** 지금 들리는 사람 (최근 0.3초 안에 소리가 온 보낸 사람 번호) */
    @Synchronized
    fun hearing(now: Long): List<Long> = sources.entries.filter { now - it.value.lastRx < HEARING_MS }.map { it.key }.sorted()

    /** 들리는 소리 중 "나에게만" 온 개별 호출이 있는가 */
    @Synchronized
    fun hearingPrivate(now: Long): Boolean = sources.values.any { now - it.lastRx < HEARING_MS && it.priv }

    @Synchronized
    fun clear() {
        sources.clear()
    }

    private fun raiseDelay(now: Long) {
        delayMs = minOf(DELAY_MAX_MS, delayMs + DELAY_UP_MS)
        lastLate = now
        late++
    }

    /** 10초 동안 늦은 조각이 없으면 지연 흡수를 조금씩 줄임 */
    private fun relax(now: Long) {
        if (delayMs > DELAY_MIN_MS && now - lastLate > RELAX_MS) {
            delayMs = maxOf(DELAY_MIN_MS, delayMs - DELAY_DOWN_MS)
            lastLate = now
        }
    }
}
