package com.camcue.app

import android.annotation.SuppressLint
import android.annotation.TargetApi
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock

/**
 * 인터컴 소리 경로 고르기: 블루투스(통화용 마이크) > USB 헤드셋 > 유선 이어폰 > (허용했을 때만) 스피커 > 없음.
 *  - 안드로이드 12 이상: setCommunicationDevice (블루투스 SCO · LE 오디오 포함)
 *  - 11 이하: startBluetoothSco · setSpeakerphoneOn (예전 방식)
 * 이어폰이 없으면 받은 소리를 끈다 (폰 스피커 소리가 카메라·현장 마이크로 들어가 울리는 것 방지). 마이크는 그대로 쓸 수 있음.
 * 모든 메서드는 메인 스레드에서 부른다. route 값은 웹 화면(AppIntercomState.route)과 같은 이름.
 * (장치 종류 상수는 컴파일 때 숫자로 들어가므로, 그 종류가 없는 예전 안드로이드에서는 그냥 일치하는 장치가 없을 뿐이다 → InlinedApi 무시)
 */
@SuppressLint("InlinedApi")
class AudioRouter(private val ctx: Context, private val onChange: () -> Unit) {
    /** bt · usb · wired · speaker · none · starting */
    @Volatile
    var route = "starting"
        private set
    @Volatile
    var routeName: String? = null
        private set
    @Volatile
    var speakerAllowed = false
        private set

    /** 받은 소리를 끔 (이어폰 없음 · 준비 중) */
    val muted: Boolean get() = route == "none" || route == "starting"

    private val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val main = Handler(Looper.getMainLooper())
    private var started = false
    private var savedMode = AudioManager.MODE_NORMAL
    private var focus: AudioFocusRequest? = null
    /** 안드로이드 12+: 고른 장치로 실제로 바뀔 때까지 "준비 중" (블루투스 연결에 1~2초) */
    private var pendingId = 0
    private var pendingUntil = 0L
    private var commListener: AudioManager.OnCommunicationDeviceChangedListener? = null
    // 11 이하 블루투스 SCO
    private var scoWanted = false
    /** 11 이하에서는 startBluetoothSco 를 부른 횟수만큼 stopBluetoothSco 를 불러야 끊긴다 (참조 계수) */
    private var scoStarts = 0
    private var scoConnected = false
    private var scoRetries = 0
    private var scoReceiver: BroadcastReceiver? = null

    private val reselect = Runnable { select() }
    private val deviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) = later()
        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) = later()
    }

    /** 장치 연결·해제는 한꺼번에 여러 개 오므로 잠시 모았다가 한 번에 고름 */
    private fun later() {
        main.removeCallbacks(reselect)
        main.postDelayed(reselect, 300)
    }

    fun start() {
        if (started) return
        started = true
        savedMode = am.mode
        requestFocus()
        am.mode = AudioManager.MODE_IN_COMMUNICATION
        am.registerAudioDeviceCallback(deviceCallback, main)
        if (Build.VERSION.SDK_INT >= 31) {
            val l = AudioManager.OnCommunicationDeviceChangedListener { main.post { if (started) update31() } }
            am.addOnCommunicationDeviceChangedListener(ctx.mainExecutor, l)
            commListener = l
        } else {
            registerSco()
        }
        select()
    }

    fun stop() {
        if (!started) return
        started = false
        main.removeCallbacks(reselect)
        main.removeCallbacks(scoRetry)
        main.removeCallbacks(pendingCheck)
        am.unregisterAudioDeviceCallback(deviceCallback)
        if (Build.VERSION.SDK_INT >= 31) {
            commListener?.let { am.removeOnCommunicationDeviceChangedListener(it) }
            commListener = null
            am.clearCommunicationDevice()
        } else {
            scoReceiver?.let { runCatching { ctx.unregisterReceiver(it) } }
            scoReceiver = null
            stopSco()
            speakerLegacy(false)
        }
        am.mode = if (savedMode == AudioManager.MODE_IN_COMMUNICATION) AudioManager.MODE_NORMAL else savedMode
        abandonFocus()
        route = "starting"
        routeName = null
    }

    /** 이어폰이 없을 때 스피커로 듣기 (울림 주의) */
    fun setSpeakerAllowed(on: Boolean) {
        speakerAllowed = on
        if (started) select()
    }

    private fun select() {
        if (!started) return
        if (Build.VERSION.SDK_INT >= 31) select31() else selectLegacy()
    }

    private fun set(r: String, name: String?) {
        if (r == route && name == routeName) return
        route = r
        routeName = name
        onChange()
    }

    // ── 안드로이드 12 이상 ──
    @TargetApi(31)
    private fun select31() {
        val devices = am.availableCommunicationDevices
        fun find(vararg types: Int): AudioDeviceInfo? = firstOfTypes(devices, types)
        val pick = find(*HEADSETS) ?: if (speakerAllowed) find(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) else find(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE)
        if (pick == null) {
            am.clearCommunicationDevice()
        } else if (am.communicationDevice?.id != pick.id) {
            val ok = runCatching { am.setCommunicationDevice(pick) }.getOrDefault(false)
            if (ok) {
                pendingId = pick.id
                pendingUntil = SystemClock.elapsedRealtime() + 4000
                main.removeCallbacks(pendingCheck)
                main.postDelayed(pendingCheck, 4100)
            }
        }
        update31()
    }

    private val pendingCheck = Runnable { if (started && Build.VERSION.SDK_INT >= 31) update31() }

    /** 지금 실제 통화 장치로 표시 (고른 장치로 아직 안 바뀌었으면 잠시 "준비 중") */
    @TargetApi(31)
    private fun update31() {
        val cur = am.communicationDevice
        if (pendingId != 0) {
            if (cur?.id == pendingId || SystemClock.elapsedRealtime() > pendingUntil) {
                pendingId = 0
            } else {
                set("starting", null)
                return
            }
        }
        set(routeOf(cur?.type), if (cur != null && cur.type in BT_TYPES) cur.productName?.toString() else null)
    }

    /** types 순서(우선순위)대로 처음 있는 장치 */
    private fun firstOfTypes(devices: List<AudioDeviceInfo>, types: IntArray): AudioDeviceInfo? {
        for (t in types) devices.firstOrNull { it.type == t }?.let { return it }
        return null
    }

    private fun routeOf(type: Int?): String = when (type) {
        null -> "none"
        in BT_TYPES -> "bt"
        AudioDeviceInfo.TYPE_USB_HEADSET -> "usb"
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "wired"
        // 시스템이 스피커로 돌렸어도 허용하지 않았으면 소리를 끔
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> if (speakerAllowed) "speaker" else "none"
        else -> "none"
    }

    // ── 안드로이드 11 이하 ──
    @Suppress("DEPRECATION")
    private fun selectLegacy() {
        val outs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
        fun find(vararg types: Int): AudioDeviceInfo? = firstOfTypes(outs, types)
        val bt = find(AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
        when {
            bt != null -> {
                speakerLegacy(false)
                if (!scoWanted) {
                    scoWanted = true
                    scoRetries = 0
                    am.startBluetoothSco()
                    scoStarts++
                }
                am.isBluetoothScoOn = true
                set(if (scoConnected) "bt" else "starting", bt.productName?.toString())
            }
            find(AudioDeviceInfo.TYPE_USB_HEADSET) != null -> {
                stopSco()
                speakerLegacy(false)
                set("usb", null)
            }
            find(AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES) != null -> {
                stopSco()
                speakerLegacy(false)
                set("wired", null)
            }
            speakerAllowed -> {
                stopSco()
                speakerLegacy(true)
                set("speaker", null)
            }
            else -> {
                stopSco()
                speakerLegacy(false)
                set("none", null)
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun registerSco() {
        val r = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                if (isInitialStickyBroadcast) return // 등록할 때 오는 예전 상태
                when (i.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, AudioManager.SCO_AUDIO_STATE_ERROR)) {
                    AudioManager.SCO_AUDIO_STATE_CONNECTED -> {
                        scoConnected = true
                        scoRetries = 0
                        select()
                    }
                    AudioManager.SCO_AUDIO_STATE_DISCONNECTED, AudioManager.SCO_AUDIO_STATE_ERROR -> {
                        val was = scoConnected
                        scoConnected = false
                        // 연결 실패·끊김: 블루투스가 아직 있으면 2초 뒤 다시 (3번까지)
                        if (scoWanted && started && scoRetries < 3) {
                            scoRetries++
                            main.removeCallbacks(scoRetry)
                            main.postDelayed(scoRetry, 2000)
                        } else if (was || scoRetries >= 3) {
                            select()
                        }
                    }
                }
            }
        }
        scoReceiver = r
        val filter = IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED)
        if (Build.VERSION.SDK_INT >= 33) ctx.registerReceiver(r, filter, Context.RECEIVER_NOT_EXPORTED) else ctx.registerReceiver(r, filter)
    }

    @Suppress("DEPRECATION")
    private val scoRetry = Runnable {
        if (started && scoWanted) {
            am.startBluetoothSco()
            scoStarts++
            am.isBluetoothScoOn = true
        }
    }

    @Suppress("DEPRECATION")
    private fun stopSco() {
        main.removeCallbacks(scoRetry)
        if (!scoWanted) return
        scoWanted = false
        scoConnected = false
        am.isBluetoothScoOn = false
        repeat(maxOf(1, scoStarts)) { am.stopBluetoothSco() }
        scoStarts = 0
    }

    @Suppress("DEPRECATION")
    private fun speakerLegacy(on: Boolean) {
        if (am.isSpeakerphoneOn != on) am.isSpeakerphoneOn = on
    }

    // ── 오디오 포커스: 켜져 있는 동안 음악 등 다른 소리는 멈춤 ──
    private fun requestFocus() {
        if (Build.VERSION.SDK_INT >= 26) {
            val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setOnAudioFocusChangeListener({ }, main)
                .build()
            am.requestAudioFocus(req)
            focus = req
        } else {
            @Suppress("DEPRECATION")
            am.requestAudioFocus(null, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN)
        }
    }

    private fun abandonFocus() {
        if (Build.VERSION.SDK_INT >= 26) {
            focus?.let { am.abandonAudioFocusRequest(it) }
            focus = null
        } else {
            @Suppress("DEPRECATION")
            am.abandonAudioFocus(null)
        }
    }

    private companion object {
        /** 블루투스 계열: LE 오디오 헤드셋 · 통화(SCO) · 보청기 */
        val BT_TYPES = intArrayOf(AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_HEARING_AID).toSet()
        /** 이어폰 우선순위 */
        val HEADSETS = intArrayOf(
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_HEARING_AID,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        )
    }
}
