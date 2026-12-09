package com.camcue.app

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.Gravity
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.text.TextUtils
import android.widget.ScrollView
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder

/**
 * PGM 모니터: OBS 등에서 보내는 NDI® 영상(PGM)을 띄우고, 테두리로 내 카메라 탈리를 보여 준다.
 *  - 탈리는 캠큐 서버의 /api/tally/stream?cam=N (기기용 탈리 통로)에서 받는다 → 스위처 종류와 무관
 *  - 기본은 저대역 프록시(약 640×360)로 받아 Wi-Fi 부담을 줄인다 (오디오는 받지 않음)
 *  - 영상은 네이티브(ndi_jni.cpp)가 화면 주사(vsync)에 맞춰 고른 간격으로 GPU 로 그린다
 *  - 보는 동안 Wi-Fi 저지연 모드(절전 끔)를 켠다 → 패킷이 몰려 오는 현상(지터) 감소
 * NDI® is a registered trademark of Vizrt NDI AB. https://ndi.video
 */
class PgmMonitor(private val activity: Activity) : FrameLayout(activity), SurfaceHolder.Callback {
    companion object {
        const val PREF_ON = "ndi_monitor_on"
        private const val PREF_NAME = "ndi_source_name"
        private const val PREF_URL = "ndi_source_url"
        private const val PREF_IPS = "ndi_extra_ips"
        private const val PREF_LOW = "ndi_low_bandwidth"
        private const val PREF_PACING = "ndi_pacing"
        private const val FIND_MS = 3000
        /** 연결은 됐는데 이 시간 동안 영상이 한 장도 없으면 "오디오 제외" 요청을 빼고 다시 연결 (오래된 송출기 대비) */
        private const val VIDEO_ONLY_GRACE_MS = 5000L
        const val NDI_NOTICE = "NDI® is a registered trademark of Vizrt NDI AB"
        const val NDI_URL = "https://ndi.video"

        fun openNdiSite(ctx: Context) {
            try {
                ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(NDI_URL)))
            } catch (_: Exception) {
                // 브라우저가 없는 기기
            }
        }

        /** 기기 테마와 상관없이 어두운 대화상자 (글자색을 밝게 쓰므로) */
        fun dialog(ctx: Context): AlertDialog.Builder = AlertDialog.Builder(ctx, android.R.style.Theme_Material_Dialog_Alert)

        /**
         * 자동 찾기(mDNS)는 멀티캐스트를 받아야 하므로 그동안 Wi-Fi 멀티캐스트 잠금을 잡는다.
         * (안드로이드 일부 버전은 잠금이 없으면 멀티캐스트 패킷을 버림)
         */
        fun <T> withMulticast(ctx: Context, block: () -> T): T {
            val lock = (ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
                .createMulticastLock("camcue-ndi-find").apply { setReferenceCounted(false) }
            return try {
                lock.acquire()
                block()
            } finally {
                if (lock.isHeld) lock.release()
            }
        }
    }

    private val prefs = activity.getSharedPreferences("camcue", Context.MODE_PRIVATE)
    private val main = Handler(Looper.getMainLooper())
    private val surface = SurfaceView(activity)
    private val frame = FrameLayout(activity)
    private val tallyLabel = Ui.text(activity, "", 15f, Color.WHITE, bold = true)
    private val status = Ui.text(activity, "", 11f, Ui.TEXT)
    private val message = Ui.text(activity, "", 15f, Ui.TEXT)

    /** 소스를 고른 뒤 부를 함수 (모니터가 꺼져 있으면 켜기 등) */
    var onSourceChosen: (() -> Unit)? = null

    @Volatile private var recv = 0L
    @Volatile private var running = false
    /** 연결 시도 번호: 늦게 끝난 이전 시도가 새 연결을 덮어쓰거나 남지 않게 */
    private var attempt = 0
    private var surfaceReady = false
    private var videoW = 16
    private var videoH = 9
    private var lastShown = 0L
    private var lastStatsAt = 0L
    private var connectedAt = 0L
    /** 이번 실행에서 "오디오 제외(video only)" 요청이 안 통한 송출기를 만났으면 일반 방식으로 */
    private var videoOnlyBroken = false
    private var usingVideoOnly = false
    private var multicast: WifiManager.MulticastLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    // 탈리 (캠큐 서버)
    @Volatile private var host = ""
    @Volatile private var port = 38080
    @Volatile private var proto = "http"
    @Volatile private var camera = 1
    @Volatile private var tallyConn: HttpURLConnection? = null
    @Volatile private var tallyThread: Thread? = null

    init {
        setBackgroundColor(Color.BLACK)
        surface.holder.setFormat(PixelFormat.RGBX_8888)
        surface.holder.addCallback(this)
        frame.setPadding(Ui.dp(activity, 4), Ui.dp(activity, 4), Ui.dp(activity, 4), Ui.dp(activity, 4))
        frame.setBackgroundColor(Ui.BORDER)
        frame.addView(surface, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        addView(frame, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT, Gravity.CENTER))

        // 탈리·상태 글자는 크기를 고정 → 탈리가 바뀌어도 화면 배치를 다시 계산하지 않음 (UI 스레드 부담 ↓)
        tallyLabel.setPadding(Ui.dp(activity, 8), Ui.dp(activity, 2), Ui.dp(activity, 8), Ui.dp(activity, 2))
        tallyLabel.gravity = Gravity.CENTER
        tallyLabel.isSingleLine = true
        tallyLabel.visibility = View.INVISIBLE
        addView(tallyLabel, LayoutParams(Ui.dp(activity, 104), LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.START).apply {
            setMargins(Ui.dp(activity, 10), Ui.dp(activity, 10), 0, 0)
        })
        status.setShadowLayer(3f, 0f, 0f, Color.BLACK)
        status.isSingleLine = true
        status.ellipsize = TextUtils.TruncateAt.END
        addView(status, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.START).apply {
            setMargins(Ui.dp(activity, 10), 0, Ui.dp(activity, 10), Ui.dp(activity, 6))
        })
        message.gravity = Gravity.CENTER
        message.setShadowLayer(3f, 0f, 0f, Color.BLACK)
        addView(message, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT, Gravity.CENTER))
        val gear = Ui.text(activity, "⚙", 22f, Color.WHITE).apply {
            setPadding(Ui.dp(activity, 12), Ui.dp(activity, 6), Ui.dp(activity, 12), Ui.dp(activity, 6))
            setShadowLayer(3f, 0f, 0f, Color.BLACK)
            setOnClickListener { showSettings() }
        }
        addView(gear, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.END))
    }

    // 영상 비율을 지키며 가운데 배치 (테두리 = 탈리)
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
        val w = measuredWidth
        val h = measuredHeight
        if (w == 0 || h == 0) return
        var fw = w
        var fh = (w.toLong() * videoH / videoW).toInt()
        if (fh > h) {
            fh = h
            fw = (h.toLong() * videoW / videoH).toInt()
        }
        val lp = frame.layoutParams as LayoutParams
        if (lp.width != fw || lp.height != fh) {
            lp.width = fw
            lp.height = fh
            frame.layoutParams = lp
            super.onMeasure(widthMeasureSpec, heightMeasureSpec)
        }
    }

    fun setServer(host: String, port: Int, proto: String, camera: Int) {
        val changed = host != this.host || port != this.port || camera != this.camera || proto != this.proto
        this.host = host
        this.port = port
        this.proto = proto
        this.camera = camera
        if (changed && running) restartTally()
    }

    fun start() {
        if (running) return
        running = true
        val wifi = activity.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        multicast = wifi.createMulticastLock("camcue-ndi").apply { setReferenceCounted(false); acquire() }
        // Wi-Fi 절전을 끄고 지연 우선으로 (앱이 화면에 떠 있는 동안만 효과). 절전 중엔 패킷이 묶여 몰려 와 화면이 덜컥거림
        wifiLock = try {
            @Suppress("DEPRECATION")
            val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
            wifi.createWifiLock(mode, "camcue-ndi-pgm").apply { setReferenceCounted(false); acquire() }
        } catch (_: Exception) {
            null
        }
        connect()
        restartTally()
        main.post(statsLoop)
    }

    fun stop() {
        if (!running) return
        running = false
        main.removeCallbacks(statsLoop)
        stopTally()
        disconnect()
        multicast?.let { if (it.isHeld) it.release() }
        multicast = null
        wifiLock?.let { if (it.isHeld) it.release() }
        wifiLock = null
    }

    // ── NDI 수신 ──
    private fun connect() {
        val my = ++attempt
        val name = prefs.getString(PREF_NAME, "") ?: ""
        if (name.isEmpty()) {
            autoPick(my)
            return
        }
        val url = prefs.getString(PREF_URL, "")
        val low = prefs.getBoolean(PREF_LOW, true)
        val pacing = prefs.getInt(PREF_PACING, NdiNative.PACING_SMOOTH)
        val videoOnly = !videoOnlyBroken
        showMessage("$name\n연결 중…")
        Thread {
            val h = NdiNative.receive(name, url, low, videoOnly, pacing)
            main.post {
                // 그사이 꺼졌거나 다른 연결을 시작했으면 이 수신기는 버린다 (남겨 두면 계속 받음)
                if (!running || my != attempt) {
                    if (h != 0L) Thread { NdiNative.recvDestroy(h) }.start()
                    return@post
                }
                if (h == 0L) {
                    showMessage("NDI 수신을 시작하지 못했습니다\n(⚙ 에서 소스를 다시 고르세요)")
                    return@post
                }
                recv = h
                usingVideoOnly = videoOnly
                connectedAt = System.currentTimeMillis()
                lastShown = 0
                lastStatsAt = 0
                if (surfaceReady) NdiNative.recvSetSurface(h, surface.holder.surface)
            }
        }.start()
    }

    /** 처음 쓸 때: 소스가 하나뿐이면 그걸로 바로 연결 (보통 OBS PGM 하나) */
    private fun autoPick(my: Int) {
        showMessage("PGM 영상 소스 찾는 중…")
        val ips = prefs.getString(PREF_IPS, "")
        Thread {
            val list = withMulticast(activity) { NdiNative.find(ips, FIND_MS) }
            main.post {
                if (!running || my != attempt) return@post
                if (list.size == 1) {
                    prefs.edit().putString(PREF_NAME, list[0].name).putString(PREF_URL, list[0].url).apply()
                    connect()
                } else {
                    showMessage(if (list.isEmpty()) "NDI 소스를 찾지 못했습니다\n(오른쪽 위 ⚙ 에서 OBS PC IP 추가)" else "PGM 영상 소스를 고르세요\n(오른쪽 위 ⚙)")
                }
            }
        }.start()
    }

    private fun disconnect() {
        attempt++
        val h = recv
        recv = 0L
        if (h != 0L) {
            // 화면(Surface)부터 바로 놓게 함 → 새 수신기가 같은 화면에 곧바로 그릴 수 있음. 정리는 뒤에서
            NdiNative.recvSetSurface(h, null)
            Thread { NdiNative.recvDestroy(h) }.start()
        }
    }

    private fun reconnect() {
        disconnect()
        if (running) connect()
    }

    override fun surfaceCreated(holder: SurfaceHolder) {
        surfaceReady = true
        if (recv != 0L) NdiNative.recvSetSurface(recv, holder.surface)
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        surfaceReady = false
        if (recv != 0L) NdiNative.recvSetSurface(recv, null)
    }

    private val statsLoop = object : Runnable {
        override fun run() {
            if (!running) return
            val h = recv
            if (h != 0L) {
                val s = NdiNative.recvStats(h)
                val now = System.currentTimeMillis()
                val w = s[3].toInt()
                val hgt = s[4].toInt()
                if (w > 0 && hgt > 0 && (w * videoH != hgt * videoW)) {
                    videoW = w
                    videoH = hgt
                    requestLayout()
                }
                val name = prefs.getString(PREF_NAME, "") ?: ""
                if (s[0] == 0L) showMessage("$name\n연결 중… (OBS NDI 출력 · 같은 Wi-Fi 확인)") else if (s[5] > 0) hideMessage()
                // 연결은 됐는데 영상이 안 옴 → "오디오 제외" 요청을 모르는 송출기일 수 있음 → 일반 방식으로 다시
                if (usingVideoOnly && s[0] > 0 && s[1] == 0L && now - connectedAt > VIDEO_ONLY_GRACE_MS) {
                    videoOnlyBroken = true
                    reconnect()
                    main.postDelayed(this, 1000)
                    return
                }
                status.text = if (s[0] > 0 && w > 0) statusLine(s, now) else "NDI® · 연결 대기"
                lastShown = s[5]
                lastStatsAt = now
            }
            main.postDelayed(this, 1000)
        }
    }

    /** 예: NDI® 1920×1080 · 30fps · 화면 120Hz · 버퍼 +8ms · 끊김 0 */
    private fun statusLine(s: LongArray, now: Long): String {
        val shownFps = if (lastStatsAt > 0 && now > lastStatsAt) (s[5] - lastShown) * 1000.0 / (now - lastStatsAt) else 0.0
        val sb = StringBuilder("NDI® ${s[3]}×${s[4]} · ${"%.0f".format(shownFps)}fps")
        if (s[9] > 0) sb.append(" · 화면 ${"%.0f".format(s[9] / 1000.0)}Hz")
        if (prefs.getInt(PREF_PACING, NdiNative.PACING_SMOOTH) != NdiNative.PACING_DIRECT) sb.append(" · 버퍼 +${s[8] / 1000}ms")
        sb.append(" · 끊김 ${s[2] + s[6]}")
        if (s[11] == 3L) sb.append(" · CPU")
        return sb.toString()
    }

    // ── 탈리 (캠큐 서버 기기용 통로) ──
    private fun restartTally() {
        stopTally()
        if (host.isEmpty()) return
        val url = "$proto://$host:$port/api/tally/stream?cam=$camera"
        val t = Thread {
            while (running && Thread.currentThread() === tallyThread) {
                try {
                    val c = (URL(url).openConnection() as HttpURLConnection).apply {
                        connectTimeout = 3000
                        readTimeout = 10_000 // 서버가 4초마다 연결 확인 줄을 보냄
                    }
                    tallyConn = c
                    BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8)).use { reader ->
                        while (running && Thread.currentThread() === tallyThread) {
                            val line = reader.readLine() ?: break
                            if (line.startsWith("data: ")) {
                                val st = parse(line.substring(6))["st"] ?: "off"
                                main.post { showTally(st) }
                            }
                        }
                    }
                } catch (_: Exception) {
                    // 끊김 → 잠시 후 다시
                } finally {
                    tallyConn?.disconnect()
                    tallyConn = null
                }
                // 끊긴 동안 옛 탈리를 남기지 않음
                main.post { showTally("off") }
                try {
                    Thread.sleep(2000)
                } catch (_: InterruptedException) {
                    break
                }
            }
        }
        tallyThread = t
        t.start()
    }

    private fun stopTally() {
        val t = tallyThread
        tallyThread = null
        val c = tallyConn
        if (c != null) Thread { c.disconnect() }.start()
        t?.interrupt()
        showTally("off")
    }

    private val tallyPgm by lazy { Ui.box(activity, Ui.BAD, Ui.BAD, 1, 6) }
    private val tallyPvw by lazy { Ui.box(activity, Ui.OK, Ui.OK, 1, 6) }

    private fun parse(q: String): Map<String, String> = q.split('&').mapNotNull {
        val i = it.indexOf('=')
        if (i <= 0) null else it.substring(0, i) to URLDecoder.decode(it.substring(i + 1), "UTF-8")
    }.toMap()

    private fun showTally(st: String) {
        when (st) {
            "pgm" -> {
                frame.setBackgroundColor(Ui.BAD)
                tallyLabel.text = "● ON AIR"
                tallyLabel.background = tallyPgm
                tallyLabel.visibility = View.VISIBLE
            }
            "pvw" -> {
                frame.setBackgroundColor(Ui.OK)
                tallyLabel.text = "PVW"
                tallyLabel.background = tallyPvw
                tallyLabel.visibility = View.VISIBLE
            }
            else -> {
                frame.setBackgroundColor(Ui.BORDER)
                tallyLabel.visibility = View.INVISIBLE
            }
        }
    }

    private fun showMessage(text: String) {
        message.text = text
        message.visibility = View.VISIBLE
    }

    private fun hideMessage() {
        message.visibility = View.GONE
    }

    // ── 설정: 소스 고르기 · IP 직접 추가 · 화질 (NDI 표기·링크 포함) ──
    fun showSettings() {
        val ctx = activity
        val pad = Ui.dp(ctx, 18)
        val col = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }
        col.addView(Ui.text(ctx, "PGM 영상 소스 (NDI®)", 18f, bold = true))
        col.addView(Ui.text(ctx, "OBS: 도구 → DistroAV NDI 설정 → Main Output 켜기. 폰과 OBS PC 는 같은 Wi-Fi 여야 합니다.", 13f, Ui.MUTED))

        val found = Ui.text(ctx, "소스 찾는 중…", 14f, Ui.MUTED)
        col.addView(found, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = Ui.dp(ctx, 12) })
        val group = RadioGroup(ctx)
        col.addView(group)
        val sources = mutableListOf<NdiNative.Source>()

        val ips = EditText(ctx).apply {
            hint = "OBS PC IP (예: 192.168.0.10, 쉼표로 여러 개)"
            setText(prefs.getString(PREF_IPS, ""))
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setTextColor(Ui.TEXT)
            setHintTextColor(Ui.MUTED)
        }
        col.addView(Ui.text(ctx, "소스가 안 보이면 IP 직접 추가 후 [다시 찾기] (공유기가 자동 찾기를 막는 경우)", 13f, Ui.MUTED).apply { setPadding(0, Ui.dp(ctx, 14), 0, 0) })
        col.addView(ips)

        val low = CheckBox(ctx).apply {
            text = "저대역 프록시 (약 640×360, Wi-Fi 권장)"
            isChecked = prefs.getBoolean(PREF_LOW, true)
            setTextColor(Ui.TEXT)
        }
        col.addView(low)

        // 화면 리듬: 지연 ↔ 부드러움
        col.addView(Ui.text(ctx, "화면 리듬", 14f, Ui.TEXT, bold = true).apply { setPadding(0, Ui.dp(ctx, 12), 0, 0) })
        val pacingNow = prefs.getInt(PREF_PACING, NdiNative.PACING_SMOOTH)
        val pacingGroup = RadioGroup(ctx)
        listOf(
            NdiNative.PACING_SMOOTH to "부드럽게 (기본) — Wi-Fi 흔들림만큼만 자동으로 기다림",
            NdiNative.PACING_SMOOTHER to "더 부드럽게 — 불안정한 Wi-Fi (지연 조금 늘어남)",
            NdiNative.PACING_DIRECT to "지연 최소 — 도착 즉시 표시 (화면 전환·움직임에서 덜컥거릴 수 있음)",
        ).forEach { (value, label) ->
            pacingGroup.addView(RadioButton(ctx).apply {
                id = View.generateViewId()
                text = label
                tag = value
                setTextColor(Ui.TEXT)
                isChecked = value == pacingNow
            })
        }
        col.addView(pacingGroup)

        // NDI 사용 조건: NDI 를 고르는 곳 가까이에 ndi.video 링크와 상표 표기
        col.addView(Ui.text(ctx, NDI_NOTICE, 12f, Ui.MUTED).apply { setPadding(0, Ui.dp(ctx, 16), 0, 0) })
        col.addView(Ui.text(ctx, "ndi.video  ↗", 14f, Ui.ACCENT, bold = true).apply {
            setPadding(0, Ui.dp(ctx, 6), 0, Ui.dp(ctx, 6))
            setOnClickListener { openNdiSite(ctx) }
        })

        var searchNo = 0
        fun search() {
            val my = ++searchNo
            found.text = "소스 찾는 중… (${FIND_MS / 1000}초)"
            group.removeAllViews()
            sources.clear()
            val extra = ips.text.toString()
            Thread {
                val list = withMulticast(ctx) { NdiNative.find(extra, FIND_MS) }
                main.post {
                    if (my != searchNo) return@post // 그사이 [다시 찾기]를 또 누름 → 최신 결과만
                    val current = prefs.getString(PREF_NAME, "")
                    list.forEachIndexed { i, src ->
                        sources += src
                        group.addView(RadioButton(ctx).apply {
                            id = View.generateViewId()
                            text = src.name
                            tag = i
                            setTextColor(Ui.TEXT)
                            isChecked = src.name == current
                        })
                    }
                    found.text = if (list.isEmpty()) "소스를 찾지 못했습니다 — OBS NDI 출력 · 같은 Wi-Fi · IP 직접 추가를 확인하세요" else "소스 ${list.size}개 — 하나를 고르세요"
                }
            }.start()
        }

        dialog(ctx)
            .setView(ScrollView(ctx).apply { addView(col) })
            .setPositiveButton("연결") { _, _ ->
                val checked = group.findViewById<RadioButton>(group.checkedRadioButtonId)
                val pacing = pacingGroup.findViewById<RadioButton>(pacingGroup.checkedRadioButtonId)?.tag as Int? ?: NdiNative.PACING_SMOOTH
                val e = prefs.edit().putString(PREF_IPS, ips.text.toString().trim()).putBoolean(PREF_LOW, low.isChecked).putInt(PREF_PACING, pacing)
                if (checked != null) {
                    val src = sources[checked.tag as Int]
                    e.putString(PREF_NAME, src.name).putString(PREF_URL, src.url)
                }
                e.apply()
                reconnect()
                onSourceChosen?.invoke()
            }
            .setNeutralButton("다시 찾기", null)
            .setNegativeButton("닫기", null)
            .create()
            .apply {
                setOnShowListener { getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener { search() } }
                show()
            }
        search()
    }
}
