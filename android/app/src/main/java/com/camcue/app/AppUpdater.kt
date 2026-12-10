package com.camcue.app

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.provider.Settings
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * 앱 자체 업데이트: 캠큐 PC(같은 Wi-Fi)의 /app 에서 새 APK 를 받아 PackageInstaller 로 설치.
 *
 *  - 안드로이드 12 이상 + 같은 서명 + 자기 자신 업데이트 → UPDATE_PACKAGES_WITHOUT_USER_ACTION 으로 확인 창 없이 설치될 수 있음
 *    (조건이 안 맞으면 시스템 확인 창이 뜨고 [업데이트]를 누르면 됨 — STATUS_PENDING_USER_ACTION)
 *  - 처음 한 번은 "이 출처의 앱 설치 허용"(알 수 없는 앱 설치) 설정이 필요할 수 있음 → 설정 화면을 열어 줌
 *  - 받는 동안 Wi-Fi 잠금(절전 끔·고성능): 절전 중엔 데이터가 묶여 띄엄띄엄 와서 느려질 수 있음 (v0.1.9 앱부터)
 *  - 설치되면 앱이 닫히고, "업데이트 완료" 알림을 누르면 다시 열림 (마지막 카메라로 자동 접속)
 */
object AppUpdater {
    private const val ACTION_STATUS = "com.camcue.app.UPDATE_STATUS"
    private const val CHANNEL = "update"
    private const val CONNECT_MS = 8000
    private const val READ_MS = 20000

    @Volatile var phase = "idle" // idle · permission · downloading · installing · confirm · error
        private set
    @Volatile var received = 0L
        private set
    @Volatile var total = 0L
        private set
    @Volatile var error: String? = null
        private set
    @Volatile var target: String? = null
        private set
    @Volatile private var worker: Thread? = null

    fun stateJson(): String = JSONObject()
        .put("phase", phase)
        .put("received", received)
        .put("total", total)
        .put("error", error ?: JSONObject.NULL)
        .put("target", target ?: JSONObject.NULL)
        .toString()

    /** 0.1.7 → 107 (app/build.gradle.kts 의 versionCode 와 같은 계산) */
    fun versionCodeOf(version: String): Long? {
        val m = Regex("""^v?(\d{1,4})\.(\d{1,2})\.(\d{1,2})$""").matchEntire(version.trim()) ?: return null
        val (a, b, c) = m.destructured
        return a.toLong() * 10000 + b.toLong() * 100 + c.toLong()
    }

    private fun installedCode(ctx: Context): Long {
        val info = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        return codeOf(info)
    }

    @Suppress("DEPRECATION")
    private fun codeOf(info: PackageInfo): Long = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()

    /** [설치] — 상태 JSON 을 바로 돌려주고 받기·설치는 뒤에서. 진행은 stateJson() 으로 */
    @Synchronized
    fun start(activity: Activity, apkUrl: String, version: String): String {
        if (worker?.isAlive == true || phase == "installing" || phase == "confirm") return stateJson()
        val app = activity.applicationContext
        target = version
        error = null
        val want = versionCodeOf(version)
        if (want == null || want <= installedCode(app)) {
            fail("새 버전이 아닙니다 (v$version)")
            return stateJson()
        }
        // 안드로이드 8 이상: "이 출처의 앱 설치 허용"이 꺼져 있으면 설정 화면부터
        if (Build.VERSION.SDK_INT >= 26 && !app.packageManager.canRequestPackageInstalls()) {
            phase = "permission"
            try {
                activity.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${app.packageName}")),
                )
            } catch (_: Exception) {
                fail("설정 → 앱 → CamCue → '알 수 없는 앱 설치'를 허용한 뒤 다시 [설치]를 누르세요")
            }
            return stateJson()
        }
        phase = "downloading"
        received = 0
        total = 0
        worker = Thread({ run(app, apkUrl, want) }, "camcue-update").apply { isDaemon = true; start() }
        return stateJson()
    }

    private fun fail(msg: String) {
        error = msg
        phase = "error"
    }

    private fun run(ctx: Context, apkUrl: String, want: Long) {
        try {
            val dir = File(ctx.cacheDir, "update").apply { mkdirs() }
            dir.listFiles()?.forEach { it.delete() }
            val apk = File(dir, "camcue.apk")
            val lock = wifiLock(ctx)
            try {
                download(apkUrl, apk)
            } finally {
                try {
                    if (lock?.isHeld == true) lock.release()
                } catch (_: Exception) {
                }
            }
            val info = ctx.packageManager.getPackageArchiveInfo(apk.path, 0)
                ?: throw IllegalStateException("받은 파일이 앱 설치 파일이 아닙니다")
            if (info.packageName != ctx.packageName) throw IllegalStateException("다른 앱의 설치 파일입니다 (${info.packageName})")
            val code = codeOf(info)
            if (code <= installedCode(ctx)) throw IllegalStateException("받은 앱(v${info.versionName})이 지금 앱보다 새 버전이 아닙니다")
            if (code != want) throw IllegalStateException("캠큐 PC 의 앱(v${info.versionName})이 안내된 버전과 다릅니다 — 다시 시도하세요")
            phase = "installing"
            install(ctx, apk)
        } catch (e: Exception) {
            fail(e.message ?: e.toString())
        }
    }

    /**
     * 받는 동안 Wi-Fi 절전을 끔. 안드로이드 10 이상은 LOW_LATENCY(앱이 화면에 떠 있을 때 효과 — [설치]를 누른 직후가 그 상태),
     * 그 이전은 HIGH_PERF. 기기가 거부하면 잠금 없이 받음
     */
    private fun wifiLock(ctx: Context): WifiManager.WifiLock? = try {
        val wifi = ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        @Suppress("DEPRECATION")
        val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
        wifi.createWifiLock(mode, "camcue-update").apply { setReferenceCounted(false); acquire() }
    } catch (_: Exception) {
        null
    }

    private fun download(url: String, out: File) {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = CONNECT_MS
        conn.readTimeout = READ_MS
        try {
            val code = conn.responseCode
            if (code == 404) throw IllegalStateException("캠큐 PC 에 앱 설치 파일이 없습니다")
            if (code != 200) throw IllegalStateException("앱 설치 파일을 받지 못했습니다 (HTTP $code)")
            total = conn.contentLengthLong.coerceAtLeast(0)
            conn.inputStream.use { input ->
                out.outputStream().use { output ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                        received += n
                    }
                }
            }
            if (total > 0 && received != total) throw IllegalStateException("받다가 끊겼습니다 ($received / $total 바이트) — 다시 시도하세요")
        } catch (e: java.net.SocketTimeoutException) {
            throw IllegalStateException("캠큐 PC 응답이 없습니다 — Wi-Fi 를 확인하고 다시 시도하세요")
        } finally {
            conn.disconnect()
        }
    }

    private fun install(ctx: Context, apk: File) {
        val installer = ctx.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(ctx.packageName)
            setSize(apk.length())
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        installer.openSession(id).use { session ->
            apk.inputStream().use { input ->
                session.openWrite("camcue.apk", 0, apk.length()).use { output ->
                    input.copyTo(output, 64 * 1024)
                    session.fsync(output)
                }
            }
            // 시스템이 결과를 extra 로 채워 넣으므로 MUTABLE (대상은 이 앱의 리시버로 명시)
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
            val pi = PendingIntent.getBroadcast(
                ctx, id, Intent(ACTION_STATUS).setClass(ctx, StatusReceiver::class.java).setPackage(ctx.packageName), flags,
            )
            session.commit(pi.intentSender)
        }
    }

    /** PackageInstaller 결과 */
    class StatusReceiver : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
                PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                    // 확인 창이 필요한 경우 (안드로이드 11 이하, 또는 조건 불충족) → 시스템 설치 화면 띄우기
                    phase = "confirm"
                    @Suppress("DEPRECATION")
                    val confirm = if (Build.VERSION.SDK_INT >= 33) {
                        intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                    } else {
                        intent.getParcelableExtra(Intent.EXTRA_INTENT)
                    }
                    if (confirm == null) {
                        fail("설치 확인 화면을 열지 못했습니다")
                        return
                    }
                    try {
                        ctx.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    } catch (e: Exception) {
                        fail("설치 확인 화면을 열지 못했습니다: ${e.message}")
                    }
                }
                PackageInstaller.STATUS_SUCCESS -> phase = "idle" // 보통 이 전에 앱이 교체되어 닫힘
                else -> {
                    val msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
                    fail(
                        when (status) {
                            PackageInstaller.STATUS_FAILURE_ABORTED -> "설치를 취소했습니다"
                            PackageInstaller.STATUS_FAILURE_CONFLICT, PackageInstaller.STATUS_FAILURE_INCOMPATIBLE ->
                                "설치할 수 없습니다 — 서명이 다른 앱입니다. 지금 앱을 지우고 캠큐 PC 의 QR 로 새로 설치하세요"
                            PackageInstaller.STATUS_FAILURE_STORAGE -> "저장 공간이 부족합니다"
                            PackageInstaller.STATUS_FAILURE_BLOCKED -> "기기 정책으로 설치가 막혔습니다"
                            else -> "설치하지 못했습니다" + (msg?.let { " ($it)" } ?: "")
                        },
                    )
                }
            }
        }
    }

    /** 앱이 새 버전으로 바뀐 직후 (MY_PACKAGE_REPLACED) — 눌러서 다시 여는 알림 */
    class ReplacedReceiver : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
            File(ctx.cacheDir, "update").deleteRecursively()
            val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
            if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
                nm.createNotificationChannel(NotificationChannel(CHANNEL, "앱 업데이트", NotificationManager.IMPORTANCE_HIGH))
            }
            val open = PendingIntent.getActivity(
                ctx, 0,
                Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(ctx, CHANNEL) else {
                @Suppress("DEPRECATION")
                Notification.Builder(ctx)
            }
            val n = b.setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle("CamCue v${BuildConfigCompat.versionName(ctx)} 업데이트 완료")
                .setContentText("눌러서 다시 열기")
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            try {
                nm.notify(7, n)
            } catch (_: SecurityException) {
                // 알림 권한 없음 — 앱 아이콘으로 다시 열면 됨
            }
        }
    }
}
