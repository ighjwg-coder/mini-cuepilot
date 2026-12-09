package com.camcue.app

import android.view.Surface

/**
 * NDI® 수신 네이티브 함수 (src/main/cpp/ndi_jni.cpp).
 * NDI SDK 없이 빌드한 APK 에서는 라이브러리가 없으므로 [available] = false → PGM 모니터 버튼을 숨긴다.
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

    @JvmStatic external fun init(): Boolean
    @JvmStatic external fun version(): String

    /** extraIps: 쉼표로 구분한 IP (자동 찾기가 막힌 네트워크용) */
    @JvmStatic external fun findCreate(extraIps: String?): Long
    /** "이름\n주소" 목록 */
    @JvmStatic external fun findSources(handle: Long, timeoutMs: Int): Array<String>
    @JvmStatic external fun findDestroy(handle: Long)

    @JvmStatic external fun recvCreate(name: String, url: String?, lowBandwidth: Boolean): Long
    @JvmStatic external fun recvSetSurface(handle: Long, surface: Surface?)
    /** [연결 수, 받은 프레임, 끊긴 프레임, 가로, 세로, 그린 프레임] */
    @JvmStatic external fun recvStats(handle: Long): LongArray
    @JvmStatic external fun recvDestroy(handle: Long)
}
