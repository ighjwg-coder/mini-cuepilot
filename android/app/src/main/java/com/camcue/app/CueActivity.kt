package com.camcue.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject

/**
 * CueScreen 전체 화면. 서버의 /cam/N 웹 화면을 그대로 띄우고, 앱이 하는 일:
 *  - 화면 꺼짐 방지 (브라우저의 HTTP 접속에서는 보장되지 않던 부분)
 *  - 진동 (웹 화면이 window.CamCueApp.vibrate 로 요청)
 *  - 서버가 꺼지거나 PC IP 가 바뀌면 자동으로 다시 찾아 재접속
 *  - 화면 방향 고정 (웹 화면 설정에서 선택), 뒤로 가기는 두 번 눌러야 닫힘
 *  - PGM 모니터 (NDI®): 큐 화면 위쪽 [PGM] 버튼(웹 화면이 window.CamCueApp 으로 부름)으로 OBS 등의 NDI 영상을
 *    위(가로면 왼쪽)에 띄움. 이 기능이 없는 예전 캠큐 PC 에 붙으면 오른쪽 아래에 앱 자체 [PGM] 버튼(길게 누르면 소스 설정)
 *  - 인터컴: 웹 화면의 🎧 (window.CamCueApp.intercom*) → 마이크 권한 확인 후 IntercomService 시작. 큐 화면을 닫으면 함께 꺼짐
 *  - 카메라 번호 0 = 방송실: /intercom 화면 (인터컴만)
 */
class CueActivity : Activity() {
    companion object {
        const val EXTRA_HOST = "host"
        const val EXTRA_PORT = "port"
        const val EXTRA_PROTO = "proto"
        const val EXTRA_CAMERA = "camera"
        private const val HEALTH_MS = 4000L
        private const val REQ_INTERCOM = 42
    }

    private lateinit var web: WebView
    private lateinit var overlay: TextView
    private lateinit var split: LinearLayout
    private var monitor: PgmMonitor? = null
    private var monitorButton: TextView? = null
    private val prefs by lazy { getSharedPreferences("camcue", Context.MODE_PRIVATE) }
    private val main = Handler(Looper.getMainLooper())
    private var host = ""
    private var port = 38080
    private var proto = "http"
    private var camera = 1
    private var failures = 0
    private var stopped = false
    private var checking = false
    private var lastBack = 0L
    /** 인터컴 마이크 권한을 묻는 중 */
    @Volatile private var icAsking = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        host = intent.getStringExtra(EXTRA_HOST) ?: run { finish(); return }
        port = intent.getIntExtra(EXTRA_PORT, 38080)
        proto = intent.getStringExtra(EXTRA_PROTO) ?: "http"
        camera = intent.getIntExtra(EXTRA_CAMERA, 1)

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        web = WebView(this).apply {
            setBackgroundColor(Color.BLACK)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.textZoom = 100
            addJavascriptInterface(Bridge(this@CueActivity), "CamCueApp")
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = false

                // 새로 불러올 때마다 앱 자체 [PGM] 버튼을 다시 보이게 (새 웹 화면이면 pgmButtonShown() 으로 다시 숨김)
                override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                    monitorButton?.visibility = View.VISIBLE
                }

                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (request.isForMainFrame) showOverlay("캠큐 서버에 연결할 수 없습니다\n다시 찾는 중…")
                }

                override fun onPageFinished(view: WebView, url: String) {
                    if (failures == 0) hideOverlay()
                }
            }
        }
        overlay = TextView(this).apply {
            setBackgroundColor(0xE60B0D10.toInt())
            setTextColor(Color.WHITE)
            textSize = 22f
            gravity = Gravity.CENTER
            visibility = View.GONE
            setOnClickListener { reconnect() }
        }
        split = LinearLayout(this)
        split.addView(web)
        setContentView(FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(split, FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
            // FrameLayout 자체의 overlay 속성과 이름이 겹치므로 명시
            addView(this@CueActivity.overlay, FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
            // PGM 모니터 버튼 (NDI 라이브러리가 들어 있는 APK 에서만, 방송실 인터컴 화면은 제외)
            if (NdiNative.available && camera > 0) {
                val b = Ui.text(this@CueActivity, "PGM", 13f, Color.WHITE, bold = true).apply {
                    gravity = Gravity.CENTER
                    alpha = 0.55f
                    background = Ui.box(this@CueActivity, 0xCC14181D.toInt(), 0xFF4B5563.toInt(), 1, 20)
                    setOnClickListener { setMonitor(!monitorOn()) }
                    setOnLongClickListener { openPgmSettings(); true }
                }
                monitorButton = b
                addView(b, FrameLayout.LayoutParams(Ui.dp(this@CueActivity, 56), Ui.dp(this@CueActivity, 40), Gravity.BOTTOM or Gravity.END).apply {
                    setMargins(0, 0, Ui.dp(this@CueActivity, 10), Ui.dp(this@CueActivity, 10))
                })
            }
        })
        layoutSplit()
        web.loadUrl(url())
    }

    // ── PGM 모니터 (NDI®) ──
    private fun ensureMonitor(): PgmMonitor = monitor ?: PgmMonitor(this).also {
        monitor = it
        it.setServer(host, port, proto, camera)
        // 소스를 고르면 모니터를 켬 (꺼진 상태에서 설정부터 연 경우)
        it.onSourceChosen = { if (!monitorOn()) setMonitor(true) }
    }

    private fun monitorOn() = NdiNative.available && prefs.getBoolean(PgmMonitor.PREF_ON, false)

    private fun setMonitor(on: Boolean) {
        if (!NdiNative.available) return
        prefs.edit().putBoolean(PgmMonitor.PREF_ON, on).apply()
        if (on) ensureMonitor().start() else monitor?.stop()
        layoutSplit()
    }

    private fun openPgmSettings() {
        if (NdiNative.available) ensureMonitor().showSettings()
    }

    /** 세로: 위 영상(16:9) + 아래 큐 화면 · 가로: 왼쪽 영상 + 오른쪽 큐 화면 */
    private fun layoutSplit() {
        val on = monitorOn()
        monitorButton?.alpha = if (on) 0.9f else 0.55f
        val m = if (on) ensureMonitor() else monitor
        split.removeAllViews()
        val landscape = resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
        split.orientation = if (landscape) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
        if (on && m != null) {
            if (landscape) {
                split.addView(m, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 0.62f))
                split.addView(web, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 0.38f))
            } else {
                val w = resources.displayMetrics.widthPixels
                split.addView(m, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, w * 9 / 16))
                split.addView(web, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
            }
        } else {
            split.addView(web, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.MATCH_PARENT))
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        layoutSplit()
    }

    private fun url() = if (camera == 0) "$proto://$host:$port/intercom" else "$proto://$host:$port/cam/$camera"

    // 생방송 중 손이 스쳐 큐 화면이 닫히지 않도록 2초 안에 두 번 눌러야 닫는다
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val now = System.currentTimeMillis()
        if (now - lastBack < 2000) {
            @Suppress("DEPRECATION")
            super.onBackPressed()
        } else {
            lastBack = now
            Toast.makeText(this, "한 번 더 누르면 큐 화면을 닫습니다", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onResume() {
        super.onResume()
        stopped = false
        immersive()
        web.onResume()
        main.postDelayed(healthLoop, HEALTH_MS)
        if (monitorOn()) ensureMonitor().start()
    }

    override fun onPause() {
        super.onPause()
        stopped = true
        main.removeCallbacks(healthLoop)
        web.onPause()
        monitor?.stop()
    }

    override fun onDestroy() {
        // 큐 화면을 닫으면(뒤로 두 번) 인터컴도 끔 — 화면이 꺼지거나 다른 앱으로 가는 건 계속
        if (isFinishing) IntercomService.stop(this)
        main.removeCallbacksAndMessages(null)
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) immersive()
    }

    @Suppress("DEPRECATION")
    private fun immersive() {
        if (Build.VERSION.SDK_INT >= 30) {
            window.insetsController?.let {
                it.hide(WindowInsets.Type.systemBars())
                it.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        } else {
            window.decorView.systemUiVisibility = (View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN)
        }
    }

    // ── 서버 상태 확인 → 끊기면 다시 찾아서 재접속 ──
    private val healthLoop = object : Runnable {
        override fun run() {
            if (stopped || checking) return
            checking = true
            Thread {
                val ok = Discovery.check(host, port, 2000) != null
                runOnUiThread {
                    checking = false
                    if (stopped) return@runOnUiThread
                    if (ok) {
                        if (failures > 0) {
                            failures = 0
                            hideOverlay()
                            web.loadUrl(url())
                        }
                        main.postDelayed(this, HEALTH_MS)
                    } else {
                        failures++
                        // 웹 화면도 자체 재연결을 하므로 2번 연속 실패부터 안내 + 서버 다시 찾기
                        if (failures >= 2) reconnect() else main.postDelayed(this, 1500)
                    }
                }
            }.start()
        }
    }

    private fun reconnect() {
        if (stopped) return
        showOverlay("캠큐 서버 연결 끊김\n같은 Wi-Fi 에서 다시 찾는 중…\n\n(화면을 누르면 바로 다시 시도)")
        main.removeCallbacks(healthLoop)
        Thread {
            // 같은 주소가 살아났는지 먼저, 아니면 네트워크에서 다시 찾기 (PC IP·포트가 바뀐 경우)
            val same = Discovery.check(host, port, 1500)
            val next = same ?: Discovery.find().let { list -> list.firstOrNull { it.host == host } ?: list.singleOrNull() }
            runOnUiThread {
                if (stopped) return@runOnUiThread
                if (next != null) {
                    host = next.host
                    port = next.port
                    proto = next.proto
                    getSharedPreferences("camcue", Context.MODE_PRIVATE).edit()
                        .putString("host", host).putInt("port", port).putString("name", next.name).apply()
                    failures = 0
                    hideOverlay()
                    web.loadUrl(url())
                    monitor?.setServer(host, port, proto, camera)
                    Intercom.engine?.setServer(host, port, proto)
                    main.postDelayed(healthLoop, HEALTH_MS)
                } else {
                    showOverlay("캠큐 서버를 찾지 못했습니다\nPC 의 캠큐 실행·Wi-Fi 를 확인하세요\n\n5초 후 다시 찾습니다 (누르면 바로)")
                    main.postDelayed({ reconnect() }, 5000)
                }
            }
        }.start()
    }

    private fun showOverlay(msg: String) {
        overlay.text = msg
        overlay.visibility = View.VISIBLE
    }

    private fun hideOverlay() {
        overlay.visibility = View.GONE
    }

    // ── 인터컴 ──
    private fun icPermission(): String = when {
        icAsking -> "asking"
        checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED -> "granted"
        else -> "denied"
    }

    /** "ok" · "permission"(권한 묻는 중) · "error:메시지" */
    private fun intercomStart(): String {
        if (Intercom.engine != null || Intercom.starting) return "ok"
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            icAsking = true
            val perms = mutableListOf(Manifest.permission.RECORD_AUDIO)
            // 켜짐 알림 (안드로이드 13+). 거절해도 인터컴은 동작, 알림만 안 보임
            if (Build.VERSION.SDK_INT >= 33) perms += Manifest.permission.POST_NOTIFICATIONS
            runOnUiThread { requestPermissions(perms.toTypedArray(), REQ_INTERCOM) }
            return "permission"
        }
        Intercom.starting = true
        runOnUiThread { launchIntercom() }
        return "ok"
    }

    private fun launchIntercom() {
        try {
            IntercomService.start(this, host, port, proto, camera)
            // 볼륨 버튼 = 인터컴(통화) 소리 크기
            volumeControlStream = AudioManager.STREAM_VOICE_CALL
        } catch (e: Exception) {
            Intercom.starting = false
            Toast.makeText(this, "인터컴을 켤 수 없습니다: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    private fun intercomStop() {
        IntercomService.stop(this)
        volumeControlStream = AudioManager.USE_DEFAULT_STREAM_TYPE
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_INTERCOM) return
        icAsking = false
        val i = permissions.indexOf(Manifest.permission.RECORD_AUDIO)
        if (i >= 0 && grantResults.getOrNull(i) == PackageManager.PERMISSION_GRANTED) {
            Intercom.starting = true
            launchIntercom()
        } else {
            Toast.makeText(this, "마이크 권한이 없어 인터컴을 켤 수 없습니다\n설정 → 애플리케이션 → 캠큐 → 권한 → 마이크 허용", Toast.LENGTH_LONG).show()
        }
    }

    /** 웹 화면용 상태 JSON (AppIntercomState) */
    private fun intercomState(): String {
        val perm = icPermission()
        Intercom.engine?.let { return it.stateJson(perm) }
        return JSONObject()
            .put("on", Intercom.starting)
            .put("joined", false)
            .put("id", JSONObject.NULL)
            .put("connected", false)
            .put("talk", "off")
            .put("sending", false)
            .put("route", "starting")
            .put("routeName", JSONObject.NULL)
            .put("speakerAllowed", false)
            .put("hearing", JSONArray())
            .put("hearingPrivate", false)
            .put("levelDb", -100)
            .put("delayMs", JitterMixer.DELAY_MIN_MS)
            .put("rttMs", JSONObject.NULL)
            .put("permission", perm)
            .put("error", JSONObject.NULL)
            .toString()
    }

    /** 앱 업데이트 시작 (JS 스레드에서 불림 → 화면 작업은 UI 스레드에서) */
    fun appUpdateStart(version: String): String {
        val url = "$proto://$host:$port/app"
        var result = AppUpdater.stateJson()
        val done = java.util.concurrent.CountDownLatch(1)
        runOnUiThread {
            try {
                result = AppUpdater.start(this, url, version)
            } finally {
                done.countDown()
            }
        }
        done.await(3, java.util.concurrent.TimeUnit.SECONDS)
        return result
    }

    /** 웹 화면(CueScreen)에서 window.CamCueApp 으로 부르는 기능 (웹 쪽: web/src/lib/appBridge.ts) */
    class Bridge(private val ctx: CueActivity) {
        // ── PGM 모니터 (NDI®, v0.1.4 앱부터) ──
        @JavascriptInterface
        fun hasPgm(): Boolean = NdiNative.available

        @JavascriptInterface
        fun pgmOn(): Boolean = ctx.monitorOn()

        /** 켜기/끄기, 바뀐 상태를 돌려줌 */
        @JavascriptInterface
        fun togglePgm(): Boolean {
            val on = !ctx.monitorOn()
            ctx.runOnUiThread { ctx.setMonitor(on) }
            return on && NdiNative.available
        }

        @JavascriptInterface
        fun pgmSettings() {
            ctx.runOnUiThread { ctx.openPgmSettings() }
        }

        /** 웹 화면이 자기 [PGM] 버튼을 그렸으면 앱 자체 버튼은 숨김 (겹치지 않게) */
        @JavascriptInterface
        fun pgmButtonShown() {
            ctx.runOnUiThread { ctx.monitorButton?.visibility = View.GONE }
        }

        // ── 인터컴 (v0.1.6 앱부터) ──
        @JavascriptInterface
        fun hasIntercom(): Boolean = true

        @JavascriptInterface
        fun intercomStart(): String = ctx.intercomStart()

        @JavascriptInterface
        fun intercomStop() {
            ctx.runOnUiThread { ctx.intercomStop() }
        }

        /** off · hold(0.5초마다 다시 불러야 유지) · latch, target 0 = 전체 */
        @JavascriptInterface
        fun intercomTalk(mode: String, target: Int) {
            Intercom.engine?.setTalk(mode, target)
        }

        /** 이어폰이 없을 때 스피커로 듣기 */
        @JavascriptInterface
        fun intercomSpeaker(on: Boolean) {
            ctx.runOnUiThread { Intercom.engine?.let { it.router.setSpeakerAllowed(on) } }
        }

        @JavascriptInterface
        fun intercomState(): String = ctx.intercomState()

        @JavascriptInterface
        fun vibrate(pattern: String) {
            val parts = pattern.split(',').mapNotNull { it.trim().toLongOrNull() }.filter { it in 0..5000 }
            if (parts.isEmpty()) return
            val vib: Vibrator = if (Build.VERSION.SDK_INT >= 31) {
                (ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager).defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                ctx.getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
            }
            // 패턴: 진동,쉼,진동… → Android 형식은 [대기, 진동, 쉼, 진동…]
            val timings = longArrayOf(0) + parts.toLongArray()
            if (Build.VERSION.SDK_INT >= 26) {
                vib.vibrate(VibrationEffect.createWaveform(timings, -1))
            } else {
                @Suppress("DEPRECATION")
                vib.vibrate(timings, -1)
            }
        }

        @JavascriptInterface
        fun version(): String = BuildConfigCompat.versionName(ctx)

        // ── 앱 자체 업데이트 (v0.1.7 앱부터) — 캠큐 PC 의 /app 에서 받아 설치 ──
        @JavascriptInterface
        fun hasAppUpdate(): Boolean = true

        /** version = 캠큐 PC 가 알려 준 서버 버전 (APK 도 같은 버전). 받는 주소는 앱이 접속한 서버로 고정 */
        @JavascriptInterface
        fun appUpdateStart(version: String): String = ctx.appUpdateStart(version)

        @JavascriptInterface
        fun appUpdateState(): String = AppUpdater.stateJson()

        /** auto / portrait / landscape — 카메라에 비스듬히 달아도 화면이 돌아가지 않게 */
        @JavascriptInterface
        fun setOrientation(mode: String) {
            val o = when (mode) {
                "portrait" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
                "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            }
            ctx.runOnUiThread { if (ctx.requestedOrientation != o) ctx.requestedOrientation = o }
        }
    }
}
