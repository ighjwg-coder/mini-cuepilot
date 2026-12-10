package com.camcue.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.widget.Toast
import java.util.UUID

/** 프로세스에 하나: 서비스가 만든 엔진을 웹 화면 연결(CueActivity.Bridge)에서 쓴다 */
object Intercom {
    @Volatile
    var engine: IntercomEngine? = null
    /** 서비스 시작을 요청했고 아직 엔진이 없음 (웹 화면에 "켜는 중" 으로 보이게) */
    @Volatile
    var starting = false
}

/**
 * 인터컴 포그라운드 서비스 (종류: 마이크). 화면이 꺼지거나 다른 앱을 봐도 인터컴이 계속 되게 한다.
 *  - 알림: 켜짐 표시 · [말하기 끄기](켜 둠일 때) · [인터컴 끄기]
 *  - 켜져 있는 동안: CPU 깨움 유지(PARTIAL_WAKE_LOCK) · Wi-Fi 저지연/고성능 잠금
 *    (안드로이드 14+ 는 저지연 잠금만 있고, 화면이 켜져 있고 앱이 앞에 있을 때만 동작 — 화면을 끄면 지연이 늘 수 있음)
 *  - 마이크 서비스는 화면이 보일 때만 시작할 수 있어서(안드로이드 정책) 큐 화면의 🎧 버튼으로만 켠다. 시스템이 다시 살리지 않음
 */
class IntercomService : Service() {
    companion object {
        private const val ACTION_START = "com.camcue.app.action.INTERCOM_START"
        private const val ACTION_STOP = "com.camcue.app.action.INTERCOM_STOP"
        private const val ACTION_TALK_OFF = "com.camcue.app.action.INTERCOM_TALK_OFF"
        private const val CHANNEL = "intercom"
        private const val NOTIF_ID = 4201
        /** 공연 한 번보다 넉넉하게 (끄면 바로 풀림) */
        private const val WAKE_MAX_MS = 6 * 60 * 60 * 1000L

        fun start(ctx: Context, host: String, port: Int, proto: String, camera: Int) {
            Intercom.starting = true
            val i = Intent(ctx, IntercomService::class.java).setAction(ACTION_START)
                .putExtra(CueActivity.EXTRA_HOST, host)
                .putExtra(CueActivity.EXTRA_PORT, port)
                .putExtra(CueActivity.EXTRA_PROTO, proto)
                .putExtra(CueActivity.EXTRA_CAMERA, camera)
            try {
                if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
            } catch (e: Exception) {
                Intercom.starting = false
                throw e
            }
        }

        fun stop(ctx: Context) {
            Intercom.starting = false
            ctx.stopService(Intent(ctx, IntercomService::class.java))
        }

        /** 같은 폰이 다시 참여하면 서버가 이전 참여를 지우도록 폰마다 고정된 이름 */
        fun deviceId(ctx: Context): String {
            val prefs = ctx.getSharedPreferences("camcue", Context.MODE_PRIVATE)
            prefs.getString("intercomDevice", null)?.let { return it }
            val id = "app-" + UUID.randomUUID().toString().replace("-", "").take(16)
            prefs.edit().putString("intercomDevice", id).apply()
            return id
        }
    }

    private var engine: IntercomEngine? = null
    private var router: AudioRouter? = null
    private var wake: PowerManager.WakeLock? = null
    private val wifiLocks = mutableListOf<WifiManager.WifiLock>()
    private val main = Handler(Looper.getMainLooper())
    private var camera = 1
    private var lastNotice = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_TALK_OFF -> {
                engine?.setTalk("off", IcProtocol.TARGET_ALL)
                refreshNotice()
                return START_NOT_STICKY
            }
        }
        val host = intent?.getStringExtra(CueActivity.EXTRA_HOST)
        if (host == null) {
            // 시스템이 다시 살린 경우 등 — 마이크 서비스는 화면에서만 켠다
            Intercom.starting = false
            stopSelf()
            return START_NOT_STICKY
        }
        val port = intent.getIntExtra(CueActivity.EXTRA_PORT, 38080)
        val proto = intent.getStringExtra(CueActivity.EXTRA_PROTO) ?: "http"
        val cam = intent.getIntExtra(CueActivity.EXTRA_CAMERA, 1)
        camera = cam
        // startForegroundService 뒤에는 곧바로 포그라운드로 올려야 한다 (늦으면 앱이 강제 종료)
        if (!goForeground()) {
            Intercom.starting = false
            Toast.makeText(this, "인터컴을 켤 수 없습니다 — 마이크 권한·알림을 확인하세요", Toast.LENGTH_LONG).show()
            stopSelf()
            return START_NOT_STICKY
        }
        val e = engine
        if (e != null && e.camera == cam) {
            e.setServer(host, port, proto)
        } else {
            stopEngine()
            startEngine(host, port, proto, cam)
        }
        Intercom.starting = false
        return START_NOT_STICKY
    }

    private fun goForeground(): Boolean = try {
        val n = buildNotice()
        if (Build.VERSION.SDK_INT >= 30) {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        } else {
            startForeground(NOTIF_ID, n)
        }
        true
    } catch (_: Exception) {
        false
    }

    private fun startEngine(host: String, port: Int, proto: String, cam: Int) {
        acquireLocks()
        val r = AudioRouter(this) { main.post { refreshNotice() } }
        val e = IntercomEngine(host, port, proto, if (cam == 0) "room" else "cam", cam, deviceId(this), r)
        router = r
        engine = e
        r.start()
        e.start()
        Intercom.engine = e
        main.removeCallbacks(noticeLoop)
        main.postDelayed(noticeLoop, 1000)
    }

    private fun stopEngine() {
        main.removeCallbacks(noticeLoop)
        Intercom.engine = null
        engine?.stop()
        engine = null
        router?.stop()
        router = null
        releaseLocks()
    }

    // 큐 화면을 최근 앱에서 밀어 닫으면 인터컴도 끔
    override fun onTaskRemoved(rootIntent: Intent?) {
        stopSelf()
    }

    override fun onDestroy() {
        stopEngine()
        Intercom.starting = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        main.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    // ── 잠금: CPU · Wi-Fi ──
    private fun acquireLocks() {
        releaseLocks()
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "camcue:intercom").apply {
                setReferenceCounted(false)
                acquire(WAKE_MAX_MS)
            }
        } catch (_: Exception) {
        }
        try {
            val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            if (Build.VERSION.SDK_INT >= 29) wifiLocks += wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "camcue:intercom-ll")
            // 고성능 잠금: 화면이 꺼져도 Wi-Fi 절전을 끔 (안드로이드 13 까지)
            @Suppress("DEPRECATION")
            if (Build.VERSION.SDK_INT < 34) wifiLocks += wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "camcue:intercom-hp")
            for (l in wifiLocks) {
                l.setReferenceCounted(false)
                l.acquire()
            }
        } catch (_: Exception) {
        }
    }

    private fun releaseLocks() {
        wake?.let { if (it.isHeld) it.release() }
        wake = null
        for (l in wifiLocks) if (l.isHeld) l.release()
        wifiLocks.clear()
    }

    // ── 알림 ──
    private val noticeLoop = object : Runnable {
        override fun run() {
            refreshNotice()
            main.postDelayed(this, 1000)
        }
    }

    private fun noticeText(): Pair<String, String> {
        val e = engine
        val who = if (camera == 0) "방송실" else "CAM $camera"
        val title = "캠큐 인터컴 켜짐 · $who"
        val talk = e?.talkNow() ?: "off"
        val text = when {
            e == null -> "준비 중…"
            talk == "latch" -> "● 말하는 중 (켜 둠) — 끄려면 [말하기 끄기]"
            talk == "hold" -> "● 말하는 중"
            !e.connectedNow() -> "인터컴 서버에 연결하는 중…"
            e.router.route == "none" -> "이어폰 없음 — 받는 소리 꺼짐 · 마이크는 켜져 있음"
            else -> "듣는 중 · 말하기는 큐 화면의 버튼"
        }
        return title to text
    }

    private fun refreshNotice() {
        if (engine == null) return
        val (title, text) = noticeText()
        val key = "$title|$text"
        if (key == lastNotice) return
        lastNotice = key
        try {
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIF_ID, buildNotice())
        } catch (_: Exception) {
            // 알림 권한이 없으면 표시만 안 됨 (안드로이드 13+)
        }
    }

    private fun buildNotice(): Notification {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, "인터컴", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "인터컴이 켜져 있는 동안 표시됩니다"
                    setShowBadge(false)
                },
            )
        }
        val (title, text) = noticeText()
        lastNotice = "$title|$text"
        // 알림을 누르면 앱(큐 화면)으로 — 런처 아이콘을 누른 것처럼 기존 화면을 앞으로
        val launch = (packageManager.getLaunchIntentForPackage(packageName) ?: Intent(this, MainActivity::class.java))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        val open = PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(
            this, 1, Intent(this, IntercomService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val b = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        b.setSmallIcon(R.drawable.ic_intercom)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setContentIntent(open)
        val icon = Icon.createWithResource(this, R.drawable.ic_intercom)
        if (engine?.talkNow() == "latch") {
            val off = PendingIntent.getService(
                this, 2, Intent(this, IntercomService::class.java).setAction(ACTION_TALK_OFF),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            b.addAction(Notification.Action.Builder(icon, "말하기 끄기", off).build())
        }
        b.addAction(Notification.Action.Builder(icon, "인터컴 끄기", stop).build())
        if (Build.VERSION.SDK_INT >= 31) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        return b.build()
    }
}
