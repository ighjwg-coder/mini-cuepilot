package com.camcue.app

/**
 * 인터컴 패킷 약속 — 서버·웹의 src/shared/intercom.ts 와 같은 값 (바꾸면 양쪽을 함께 고칠 것).
 *
 * 패킷 = 12바이트 머리 + 소리 (PCM 16bit 리틀 엔디언 · 16 kHz · 모노 · 20ms = 320 샘플)
 *   0-1 'C' 'I' · 2 버전(1) · 3 종류(1 소리 · 2 핑 · 3 퐁 · 4 다시 참여)
 *   4-7 앱→서버: 참여 토큰 / 서버→앱: 보낸 사람 번호 · 8-9 일련번호
 *   10-11 아래 8비트: 앱→서버 대상(0 전체 · 1~8 카메라 · 255 방송실) / 서버→앱 표시(1 나에게만) · 0x100 말 시작
 * 머리의 숫자는 빅 엔디언. 이 파일은 안드로이드 클래스를 쓰지 않는다 (JVM 단위 시험).
 */
object IcProtocol {
    const val HEADER_BYTES = 12
    const val VERSION = 1
    const val AUDIO = 1
    const val PING = 2
    const val PONG = 3
    const val REJOIN = 4

    const val SAMPLE_RATE = 16_000
    const val FRAME_SAMPLES = 320
    const val FRAME_MS = 20
    /** 한 패킷 소리 최대 (60ms) */
    const val MAX_PAYLOAD = FRAME_SAMPLES * 2 * 3

    const val TARGET_ALL = 0
    const val TARGET_ROOM = 255
    const val FLAG_PRIVATE = 1
    const val FLAG_START = 0x100

    const val PING_MS = 1000L

    class Header(val type: Int, val key: Long, val seq: Int, val aux: Int)

    fun writeHeader(buf: ByteArray, type: Int, key: Long, seq: Int, aux: Int) {
        buf[0] = 'C'.code.toByte()
        buf[1] = 'I'.code.toByte()
        buf[2] = VERSION.toByte()
        buf[3] = type.toByte()
        buf[4] = (key ushr 24).toByte()
        buf[5] = (key ushr 16).toByte()
        buf[6] = (key ushr 8).toByte()
        buf[7] = key.toByte()
        buf[8] = (seq ushr 8).toByte()
        buf[9] = seq.toByte()
        buf[10] = (aux ushr 8).toByte()
        buf[11] = aux.toByte()
    }

    /** 인터컴 패킷이 아니면 null */
    fun readHeader(buf: ByteArray, len: Int): Header? {
        if (len < HEADER_BYTES || buf[0] != 'C'.code.toByte() || buf[1] != 'I'.code.toByte() || buf[2] != VERSION.toByte()) return null
        val key = ((buf[4].toLong() and 0xff) shl 24) or ((buf[5].toLong() and 0xff) shl 16) or
            ((buf[6].toLong() and 0xff) shl 8) or (buf[7].toLong() and 0xff)
        val seq = ((buf[8].toInt() and 0xff) shl 8) or (buf[9].toInt() and 0xff)
        val aux = ((buf[10].toInt() and 0xff) shl 8) or (buf[11].toInt() and 0xff)
        return Header(buf[3].toInt() and 0xff, key, seq, aux)
    }

    /** 소리 패킷 만들기 → 길이 */
    fun encodeAudio(out: ByteArray, key: Long, seq: Int, aux: Int, pcm: ShortArray, samples: Int): Int {
        writeHeader(out, AUDIO, key, seq and 0xffff, aux and 0xffff)
        var o = HEADER_BYTES
        for (i in 0 until samples) {
            val v = pcm[i].toInt()
            out[o++] = v.toByte()
            out[o++] = (v shr 8).toByte()
        }
        return o
    }

    /** 소리 길이가 올바른가 (짝수 바이트, 0 초과, 최대 이하) */
    fun validPayload(bytes: Int): Boolean = bytes > 0 && bytes % 2 == 0 && bytes <= MAX_PAYLOAD

    /** 패킷의 소리 → 샘플 배열 (새로 만듦) */
    fun decodePcm(buf: ByteArray, len: Int): ShortArray {
        val n = (len - HEADER_BYTES) / 2
        val pcm = ShortArray(n)
        var o = HEADER_BYTES
        for (i in 0 until n) {
            pcm[i] = ((buf[o].toInt() and 0xff) or (buf[o + 1].toInt() shl 8)).toShort()
            o += 2
        }
        return pcm
    }

    /** 일련번호 a 가 b 보다 뒤인가 (65535 → 0 넘어감 고려) */
    fun seqAfter(a: Int, b: Int): Boolean {
        val d = (a - b) and 0xffff
        return d != 0 && d < 0x8000
    }

    /** 대상 정리: 0 전체 · 1~8 카메라 · 255 방송실, 그 밖은 전체 */
    fun normalizeTarget(t: Int): Int = if (t in 1..8 || t == TARGET_ROOM) t else TARGET_ALL
}
