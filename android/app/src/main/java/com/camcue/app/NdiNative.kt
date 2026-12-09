package com.camcue.app

import android.view.Surface

/**
 * NDI® 수신 네이티브 함수 (src/main/cpp/ndi_jni.cpp).
 * NDI SDK 없이 빌드한 APK, 또는 라이브러리를 못 읽는 기기에서는 [available] = false → PGM 모니터를 숨긴다.
 * 문자열은 UTF-8 바이트로 주고받는다 (JNI 기본 문자열 변환은 이모지 등이 든 이름에서 깨질 수 있음).
 * NDI® is a registered trademark of Vizrt NDI AB.
 */
object NdiNative {
    val available: Boolean by lazy {
        try {
            System.loadLibrary("ndi")
            System.loadLibrary("camcuendi")
            init()
        } catch (_: Throwable) {
            false
        }
    }

    data class Source(val name: String, val url: String)

    /** 같은 네트워크의 NDI 소스 찾기 (timeoutMs 동안 모아서). extraIps: 쉼표로 구분한 IP */
    fun find(extraIps: String?, timeoutMs: Int): List<Source> {
        val f = findCreate(extraIps?.trim()?.takeIf { it.isNotEmpty() }?.toByteArray(Charsets.UTF_8))
        if (f == 0L) return emptyList()
        try {
            return findSources(f, timeoutMs).map {
                val s = String(it, Charsets.UTF_8)
                Source(s.substringBefore('\n'), s.substringAfter('\n', ""))
            }
        } finally {
            findDestroy(f)
        }
    }

    /** 화면 리듬 (ndi_jni.cpp 와 같은 값) */
    const val PACING_SMOOTH = 0   // 부드럽게 (기본): 와이파이 지터만큼만 자동으로 기다려 고른 간격으로
    const val PACING_SMOOTHER = 1 // 더 부드럽게: 최근 최대 지터까지 흡수 (불안정한 Wi-Fi, 지연 ↑)
    const val PACING_DIRECT = 2   // 지연 최소: 도착 즉시 (디졸브·카메라 움직임에서 덜컥거릴 수 있음)

    /**
     * 수신 시작 (0 = 실패)
     * lowBandwidth: NDI 저대역 프록시(약 640×360) · videoOnly: 오디오는 받지 않음(Wi-Fi 부담 ↓, NDI 6.4+)
     */
    fun receive(name: String, url: String?, lowBandwidth: Boolean, videoOnly: Boolean, pacing: Int): Long =
        recvCreate(name.toByteArray(Charsets.UTF_8), url?.takeIf { it.isNotEmpty() }?.toByteArray(Charsets.UTF_8), lowBandwidth, videoOnly, pacing)

    @JvmStatic external fun init(): Boolean
    @JvmStatic external fun version(): String

    @JvmStatic private external fun findCreate(extraIps: ByteArray?): Long
    /** "이름\n주소" (UTF-8) 목록 */
    @JvmStatic private external fun findSources(handle: Long, timeoutMs: Int): Array<ByteArray>
    @JvmStatic private external fun findDestroy(handle: Long)

    @JvmStatic private external fun recvCreate(name: ByteArray, url: ByteArray?, lowBandwidth: Boolean, videoOnly: Boolean, pacing: Int): Long
    /** 화면 연결/해제 — 그리기 스레드가 실제로 바꿀 때까지 기다림 (null = 해제) */
    @JvmStatic external fun recvSetSurface(handle: Long, surface: Surface?)
    /**
     * [0 연결 수, 1 받은 프레임, 2 끊긴 프레임(NDI), 3 가로, 4 세로, 5 화면에 낸 프레임, 6 건너뛴 프레임,
     *  7 늦게 온 프레임, 8 지터 흡수 대기(µs), 9 화면 주사율(mHz), 10 영상 fps(×1000), 11 그리기(1 GPU, 2 GPU ES2, 3 CPU),
     *  12 시각 기준(0 timecode, 1 timestamp, 2 도착)]
     */
    @JvmStatic external fun recvStats(handle: Long): LongArray
    @JvmStatic external fun recvDestroy(handle: Long)
}
