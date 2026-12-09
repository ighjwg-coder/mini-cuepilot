package com.camcue.app

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.net.wifi.WifiManager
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
import android.widget.ScrollView
import android.widget.TextView
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder

/**
 * PGM 모니터: OBS 등에서 보내는 NDI® 영상(PGM)을 화면 위쪽에 띄우고, 테두리로 내 카메라 탈리를 보여 준다.
 *  - 탈리는 캠큐 서버의 /api/tally/stream?cam=N (기기용 탈리 통로)에서 받는다 → 스위처 종류와 무관
 *  - 기본은 저대역 프록시(약 640×360)로 받아 Wi-Fi 부담을 줄인다
 * NDI® is a registered trademark of Vizrt NDI AB. https://ndi.video
 */
class PgmMonitor(private val activity: Activity) : FrameLayout(activity), SurfaceHolder.Callback {
    companion object {
        const val PREF_ON = "ndi_monitor_on"
        private const val PREF_NAME = "ndi_source_name"
        private const val PREF_URL = "ndi_source_url"
        private const val PREF_IPS = "ndi_extra_ips"
        private const val PREF_LOW = "ndi_low_bandwidth"
        const val NDI_NOTICE = "NDI® is a registered trademark of Vizrt NDI AB"
        const val NDI_URL = "https://ndi.video"

        fun openNdiSite(ctx: Context) {
            try {
                ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(NDI_URL)))
            } catch (_: Exception) {
                // 브라우저가 없는 기기
            }
        }
    }

    private val prefs = activity.getSharedPreferences("camcue", Context.MODE_PRIVATE)
    private val main = Handler(Looper.getMainLooper())
    private val surface = SurfaceView(activity)
    private val frame = FrameLayout(activity)
    private val tallyLabel = Ui.text(activity, "", 15f, Color.WHITE, bold = true)
    private val status = Ui.text(activity, "", 12f, Ui.TEXT)
    private val message = Ui.text(activity, "", 15f, Ui.TEXT)

    @Volatile private var recv = 0L
    private var running = false
    private var surfaceReady = false
    private var videoW = 16
    private var videoH = 9
    private var lastDrawn = 0L
    private var lastStatsAt = 0L
    private var multicast: WifiManager.MulticastLock? = null

    // 탈리 (캠큐 서버)
    private var host = ""
    private var port = 38080
    private var proto = "http"
    private var camera = 1
    @Volatile private var tallyConn: HttpURLConnection? = null
    private var tallyThread: Thread? = null

    init {
        setBackgroundColor(Color.BLACK)
        surface.holder.addCallback(this)
        frame.setPadding(Ui.dp(activity, 4), Ui.dp(activity, 4), Ui.dp(activity, 4), Ui.dp(activity, 4))
        frame.setBackgroundColor(Ui.BORDER)
        frame.addView(surface, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        addView(frame, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT, Gravity.CENTER))

        tallyLabel.setPadding(Ui.dp(activity, 8), Ui.dp(activity, 2), Ui.dp(activity, 8), Ui.dp(activity, 2))
        tallyLabel.visibility = View.GONE
        addView(tallyLabel, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.START).apply {
            setMargins(Ui.dp(activity, 10), Ui.dp(activity, 10), 0, 0)
        })
        status.setShadowLayer(3f, 0f, 0f, Color.BLACK)
        addView(status, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.START).apply {
            setMargins(Ui.dp(activity, 10), 0, 0, Ui.dp(activity, 8))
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
        val changed = host != this.host || port != this.port || camera != this.camera
        this.host = host
        this.port = port
        this.proto = proto
        this.camera = camera
        if (changed && running) restartTally()
    }

    fun start() {
        if (running) return
        running = true
        multicast = (activity.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
            .createMulticastLock("camcue-ndi").apply { setReferenceCounted(false); acquire() }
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
    }

    // ── NDI 수신 ──
    private fun connect() {
        val name = prefs.getString(PREF_NAME, "") ?: ""
        if (name.isEmpty()) {
            showMessage("PGM 영상 소스를 고르세요\n(오른쪽 위 ⚙)")
            return
        }
        val url = prefs.getString(PREF_URL, "")?.takeIf { it.isNotEmpty() }
        val low = prefs.getBoolean(PREF_LOW, true)
        showMessage("$name\n연결 중…")
        Thread {
            val h = NdiNative.recvCreate(name, url, low)
            main.post {
                if (!running) {
                    if (h != 0L) Thread { NdiNative.recvDestroy(h) }.start()
                    return@post
                }
                if (h == 0L) {
                    showMessage("NDI 수신을 시작하지 못했습니다\n(⚙ 에서 소스를 다시 고르세요)")
                    return@post
                }
                recv = h
                lastDrawn = 0
                if (surfaceReady) NdiNative.recvSetSurface(h, surface.holder.surface)
            }
        }.start()
    }

    private fun disconnect() {
        val h = recv
        recv = 0L
        if (h != 0L) Thread { NdiNative.recvDestroy(h) }.start()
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
                val fps = if (lastStatsAt > 0) (s[5] - lastDrawn) * 1000.0 / (now - lastStatsAt) else 0.0
                lastDrawn = s[5]
                lastStatsAt = now
                val w = s[3].toInt()
                val hgt = s[4].toInt()
                if (w > 0 && hgt > 0 && (w * videoH != hgt * videoW)) {
                    videoW = w
                    videoH = hgt
                    requestLayout()
                }
                val name = prefs.getString(PREF_NAME, "") ?: ""
                if (s[0] == 0L) showMessage("$name\n연결 중… (OBS NDI 출력 · 같은 Wi-Fi 확인)") else if (s[5] > 0) hideMessage()
                status.text = if (s[0] > 0) "NDI® · ${w}×${hgt} · ${"%.0f".format(fps)}fps · 끊김 ${s[2]}" else "NDI® · 연결 대기"
            }
            main.postDelayed(this, 1000)
        }
    }

    // ── 탈리 (캠큐 서버 기기용 통로) ──
    private fun restartTally() {
        stopTally()
        if (host.isEmpty()) return
        val url = "$proto://$host:$port/api/tally/stream?cam=$camera"
        val t = Thread {
            while (running && Thread.currentThread() == tallyThread) {
                try {
                    val c = (URL(url).openConnection() as HttpURLConnection).apply {
                        connectTimeout = 3000
                        readTimeout = 10_000 // 서버가 4초마다 연결 확인 줄을 보냄
                    }
                    tallyConn = c
                    BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8)).use { reader ->
                        while (running) {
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
        Thread { c?.disconnect() }.start()
        t?.interrupt()
        showTally("off")
    }

    private fun parse(q: String): Map<String, String> = q.split('&').mapNotNull {
        val i = it.indexOf('=')
        if (i <= 0) null else it.substring(0, i) to URLDecoder.decode(it.substring(i + 1), "UTF-8")
    }.toMap()

    private fun showTally(st: String) {
        when (st) {
            "pgm" -> {
                frame.setBackgroundColor(Ui.BAD)
                tallyLabel.text = "● ON AIR"
                tallyLabel.background = Ui.box(activity, Ui.BAD, Ui.BAD, 1, 6)
                tallyLabel.visibility = View.VISIBLE
            }
            "pvw" -> {
                frame.setBackgroundColor(Ui.OK)
                tallyLabel.text = "PVW"
                tallyLabel.background = Ui.box(activity, Ui.OK, Ui.OK, 1, 6)
                tallyLabel.visibility = View.VISIBLE
            }
            else -> {
                frame.setBackgroundColor(Ui.BORDER)
                tallyLabel.visibility = View.GONE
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
        val sources = mutableListOf<Pair<String, String>>()

        val ips = EditText(ctx).apply {
            hint = "OBS PC IP (예: 192.168.0.10, 쉼표로 여러 개)"
            setText(prefs.getString(PREF_IPS, ""))
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setTextColor(Ui.TEXT)
            setHintTextColor(Ui.MUTED)
        }
        col.addView(Ui.text(ctx, "소스가 안 보이면 IP 직접 추가 (공유기가 자동 찾기를 막는 경우)", 13f, Ui.MUTED).apply { setPadding(0, Ui.dp(ctx, 14), 0, 0) })
        col.addView(ips)

        val low = CheckBox(ctx).apply {
            text = "저대역 프록시 (약 640×360, Wi-Fi 권장)"
            isChecked = prefs.getBoolean(PREF_LOW, true)
            setTextColor(Ui.TEXT)
        }
        col.addView(low)

        // NDI 사용 조건: NDI 를 고르는 곳 가까이에 ndi.video 링크와 상표 표기
        col.addView(Ui.text(ctx, NDI_NOTICE, 12f, Ui.MUTED).apply { setPadding(0, Ui.dp(ctx, 16), 0, 0) })
        col.addView(Ui.text(ctx, "ndi.video  ↗", 14f, Ui.ACCENT, bold = true).apply {
            setPadding(0, Ui.dp(ctx, 6), 0, Ui.dp(ctx, 6))
            setOnClickListener { openNdiSite(ctx) }
        })

        fun search() {
            found.text = "소스 찾는 중… (3초)"
            group.removeAllViews()
            sources.clear()
            val extra = ips.text.toString().trim()
            Thread {
                val f = NdiNative.findCreate(extra.ifEmpty { null })
                val list = if (f != 0L) NdiNative.findSources(f, 3000).toList() else emptyList()
                if (f != 0L) NdiNative.findDestroy(f)
                main.post {
                    val current = prefs.getString(PREF_NAME, "")
                    list.map { it.substringBefore('\n') to it.substringAfter('\n', "") }.forEach { (name, url) ->
                        sources += name to url
                        group.addView(RadioButton(ctx).apply {
                            id = View.generateViewId()
                            text = name
                            tag = sources.size - 1
                            setTextColor(Ui.TEXT)
                            isChecked = name == current
                        })
                    }
                    found.text = if (list.isEmpty()) "소스를 찾지 못했습니다 — OBS NDI 출력 · 같은 Wi-Fi · IP 직접 추가를 확인하세요" else "소스 ${list.size}개 — 하나를 고르세요"
                }
            }.start()
        }

        AlertDialog.Builder(ctx)
            .setView(ScrollView(ctx).apply { addView(col) })
            .setPositiveButton("연결") { _, _ ->
                val checked = group.findViewById<RadioButton>(group.checkedRadioButtonId)
                val e = prefs.edit().putString(PREF_IPS, ips.text.toString().trim()).putBoolean(PREF_LOW, low.isChecked)
                if (checked != null) {
                    val (name, url) = sources[checked.tag as Int]
                    e.putString(PREF_NAME, name).putString(PREF_URL, url)
                }
                e.apply()
                reconnect()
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
