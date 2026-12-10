package com.camcue.app

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.NoiseSuppressor
import android.os.Process
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.log10
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * 인터컴 엔진 (앱 = 카메라맨 폰 · 방송실 폰): 마이크 → 서버 · 서버 → 사람마다 지연 흡수 → 섞어서 이어폰.
 *  - 네트워크(참여·핑·다시 참여·보내기/받기)는 IcClient, 지연 흡수·섞기는 JitterMixer
 *  - 말하기: off · hold(웹 화면이 0.5초마다 다시 알림, 1.5초 안 오면 스스로 끔) · latch(켜 둠, 화면이 꺼져도 유지)
 *  - 말하기를 새로 시작한 첫 조각에 시작 표시 (받는 쪽이 지연 흡수를 새로 맞춤)
 * 스레드: 마이크(읽기·보내기) · 재생(섞기·쓰기) + IcClient 의 네트워크 · HTTP
 */
class IntercomEngine(
    host: String,
    port: Int,
    proto: String,
    /** cam · room */
    role: String,
    /** role = cam 일 때 카메라 번호 (방송실 = 0) */
    val camera: Int,
    deviceId: String,
    val router: AudioRouter,
) {
    companion object {
        /** hold 를 다시 알려 주지 않으면 이 시간 뒤 스스로 끔 (웹 화면이 멈추거나 넘어간 경우) */
        const val HOLD_KEEPALIVE_MS = 1500L
    }

    val mixer = JitterMixer()
    private val client = IcClient(host, port, proto, role, camera, deviceId, SystemClock::elapsedRealtime) { src, seq, aux, pcm, now ->
        mixer.push(src, seq, aux, pcm, now)
    }

    @Volatile
    var running = false
        private set
    private val threads = mutableListOf<Thread>()

    // ── 말하기 ──
    private val talkLock = Any()
    private var talk = "off"
    private var holdUntil = 0L
    @Volatile private var target = IcProtocol.TARGET_ALL
    @Volatile private var sending = false
    private var spurtStart = true
    @Volatile private var levelDb = -100.0

    // ── 오류 (화면에 한 줄) ──
    @Volatile private var micError: String? = null
    @Volatile private var playError: String? = null

    fun start() {
        if (running) return
        running = true
        client.start()
        spawn("camcue-ic-mic") { micLoop() }
        spawn("camcue-ic-play") { playLoop() }
    }

    /** 메인 스레드에서 불러도 된다 (각 스레드는 0.1초 안팎에 끝남) */
    fun stop() {
        if (!running) return
        running = false
        synchronized(talkLock) { talk = "off" }
        client.stop()
        for (t in threads) t.join(500)
        threads.clear()
    }

    /** 서버 주소가 바뀜 (PC IP 변경 등) → 다시 참여 */
    fun setServer(host: String, port: Int, proto: String) = client.setServer(host, port, proto)

    /** 웹 화면의 말하기 버튼: off · hold · latch, 대상 0 = 전체 */
    fun setTalk(mode: String, tgt: Int) {
        synchronized(talkLock) {
            target = IcProtocol.normalizeTarget(tgt)
            when (mode) {
                "hold" -> {
                    talk = "hold"
                    holdUntil = SystemClock.elapsedRealtime() + HOLD_KEEPALIVE_MS
                }
                "latch" -> talk = "latch"
                else -> talk = "off"
            }
        }
    }

    /** 지금 말하기 상태 (hold 가 시간 지나면 off) */
    fun talkNow(): String = synchronized(talkLock) {
        if (talk == "hold" && SystemClock.elapsedRealtime() > holdUntil) talk = "off"
        talk
    }

    fun connectedNow(): Boolean = client.isConnected()

    /** 웹 화면용 상태 (AppIntercomState) */
    fun stateJson(permission: String): String {
        val now = SystemClock.elapsedRealtime()
        val joined = client.joined
        return JSONObject()
            .put("on", running)
            .put("joined", joined)
            .put("id", if (joined) client.memberId else JSONObject.NULL)
            .put("connected", client.isConnected(now))
            .put("talk", talkNow())
            .put("sending", sending)
            .put("route", router.route)
            .put("routeName", router.routeName ?: JSONObject.NULL)
            .put("speakerAllowed", router.speakerAllowed)
            .put("hearing", JSONArray(mixer.hearing(now)))
            .put("hearingPrivate", mixer.hearingPrivate(now))
            .put("levelDb", levelDb.roundToInt())
            .put("delayMs", mixer.delayMs)
            .put("rttMs", if (client.rttMs >= 0) client.rttMs else JSONObject.NULL)
            .put("permission", permission)
            .put("error", micError ?: playError ?: client.error ?: JSONObject.NULL)
            .toString()
    }

    private fun spawn(name: String, body: () -> Unit) {
        val t = Thread({
            try {
                body()
            } catch (_: InterruptedException) {
                // 끝냄
            }
        }, name)
        t.isDaemon = true
        threads += t
        t.start()
    }

    // ── 마이크: 읽기 · 보내기 ──
    @SuppressLint("MissingPermission") // 권한은 CueActivity 가 서비스 시작 전에 확인
    private fun openRecorder(): Pair<AudioRecord, Int>? {
        // 안드로이드가 보장하는 건 44.1 kHz 뿐 — 16 kHz 가 안 되면 48 → 44.1 kHz 로 열고 낮춤
        for (rate in intArrayOf(IcProtocol.SAMPLE_RATE, 48_000, 44_100)) {
            val min = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            if (min <= 0) continue
            val size = maxOf(min, rate / 50 * 2 * 4)
            try {
                val r = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size)
                if (r.state == AudioRecord.STATE_INITIALIZED) return r to rate
                r.release()
            } catch (_: Exception) {
                // 다음 표본율
            }
        }
        return null
    }

    /** 통화용 울림 제거·잡음 억제 (폰이 지원하면) */
    private fun effects(session: Int): List<AudioEffect> {
        val list = mutableListOf<AudioEffect>()
        try {
            if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(session)?.let { it.enabled = true; list += it }
        } catch (_: Exception) {
        }
        try {
            if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(session)?.let { it.enabled = true; list += it }
        } catch (_: Exception) {
        }
        return list
    }

    private fun micLoop() {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        val opened = openRecorder()
        if (opened == null) {
            micError = "마이크를 열 수 없습니다 — 통화·녹음 중인 다른 앱이 없는지 확인하세요"
            return
        }
        val (rec, rate) = opened
        val fx = effects(rec.audioSessionId)
        val block = rate / 50 // 20ms
        val input = ShortArray(block)
        val frame = ShortArray(IcProtocol.FRAME_SAMPLES)
        var filled = 0
        val down = if (rate != IcProtocol.SAMPLE_RATE) Downsampler(rate) else null
        try {
            rec.startRecording()
            if (rec.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                micError = "마이크 녹음을 시작하지 못했습니다 — 다른 앱이 마이크를 쓰는 중일 수 있습니다"
                return
            }
            micError = null
            while (running) {
                val n = rec.read(input, 0, block)
                if (n < 0) {
                    micError = "마이크 읽기 오류 ($n)"
                    Thread.sleep(100)
                    continue
                }
                if (down != null) {
                    down.process(input, n) { f -> onMicFrame(f) }
                } else {
                    // 16 kHz: 320 샘플씩 정확히 묶음 (읽기가 덜 채워 오는 경우 대비)
                    var i = 0
                    while (i < n) {
                        val c = minOf(n - i, frame.size - filled)
                        System.arraycopy(input, i, frame, filled, c)
                        filled += c
                        i += c
                        if (filled == frame.size) {
                            onMicFrame(frame)
                            filled = 0
                        }
                    }
                }
            }
        } finally {
            try {
                rec.stop()
            } catch (_: Exception) {
            }
            rec.release()
            fx.forEach { runCatching { it.release() } }
            sending = false
        }
    }

    private fun onMicFrame(pcm: ShortArray) {
        var sum = 0.0
        for (v in pcm) sum += v.toDouble() * v
        val rms = sqrt(sum / pcm.size) / 32768.0
        levelDb = if (rms > 1e-5) 20 * log10(rms) else -100.0
        if (talkNow() == "off" || !client.joined) {
            sending = false
            spurtStart = true
            return
        }
        if (client.sendAudio(pcm, pcm.size, target, spurtStart)) {
            spurtStart = false
            sending = true
        }
    }

    // ── 재생: 섞기 · 쓰기 ──
    private fun openTrack(): AudioTrack? {
        val min = AudioTrack.getMinBufferSize(IcProtocol.SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (min <= 0) return null
        return try {
            val t = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setSampleRate(IcProtocol.SAMPLE_RATE)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .build(),
                )
                // 짧을수록 지연이 적음: 최소 크기 또는 60ms 중 큰 쪽
                .setBufferSizeInBytes(maxOf(min, IcProtocol.FRAME_SAMPLES * 2 * 3))
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build()
            if (t.state == AudioTrack.STATE_INITIALIZED) t else {
                t.release()
                null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun playLoop() {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        val track = openTrack()
        if (track == null) {
            playError = "이어폰·스피커 출력을 열 수 없습니다"
            return
        }
        val out = ShortArray(IcProtocol.FRAME_SAMPLES)
        try {
            track.play()
            while (running) {
                mixer.pull(out, SystemClock.elapsedRealtime(), if (router.muted) 0f else 1f)
                // 막히는 쓰기: 재생 버퍼에 자리가 날 때까지 기다림 → 이 반복이 20ms 마다 한 번으로 맞춰진다
                if (track.write(out, 0, out.size) < 0) Thread.sleep(20)
            }
        } finally {
            try {
                track.pause()
                track.flush()
                track.stop()
            } catch (_: Exception) {
            }
            track.release()
        }
    }
}
