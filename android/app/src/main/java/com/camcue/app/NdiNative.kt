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

    /** 수신 시작 (0 = 실패) */
    fun receive(name: String, url: String?, lowBandwidth: Boolean): Long =
        recvCreate(name.toByteArray(Charsets.UTF_8), url?.takeIf { it.isNotEmpty() }?.toByteArray(Charsets.UTF_8), lowBandwidth)

    @JvmStatic external fun init(): Boolean
    @JvmStatic external fun version(): String

    @JvmStatic private external fun findCreate(extraIps: ByteArray?): Long
    /** "이름\n주소" (UTF-8) 목록 */
    @JvmStatic private external fun findSources(handle: Long, timeoutMs: Int): Array<ByteArray>
    @JvmStatic private external fun findDestroy(handle: Long)

    @JvmStatic private external fun recvCreate(name: ByteArray, url: ByteArray?, lowBandwidth: Boolean): Long
    @JvmStatic external fun recvSetSurface(handle: Long, surface: Surface?)
    /** [연결 수, 받은 프레임, 끊긴 프레임, 가로, 세로, 그린 프레임] */
    @JvmStatic external fun recvStats(handle: Long): LongArray
    @JvmStatic external fun recvDestroy(handle: Long)
}
