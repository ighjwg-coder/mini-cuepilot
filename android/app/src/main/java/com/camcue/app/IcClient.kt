package com.camcue.app

import org.json.JSONObject
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 인터컴 서버 연결 (네트워크만). 안드로이드 클래스를 쓰지 않아 JVM 시험에서 실제 캠큐 서버와 붙여 본다.
 *  - 참여: POST /api/intercom/join → 토큰 · 참여자 번호 · UDP 포트
 *  - 1초마다 핑 → 퐁으로 왕복 시간·연결 상태. 서버가 모르는 토큰이라고 하면(REJOIN) 또는 10초 응답이 없으면 다시 참여
 *  - 받은 소리는 onAudio 로 (네트워크 스레드에서 부름)
 *  - 끄면 POST /api/intercom/leave (서버가 꺼져 있으면 서버가 8초 뒤 알아서 정리)
 * clock: 밀리초 단조 시계 (앱: SystemClock.elapsedRealtime)
 */
class IcClient(
    host: String,
    port: Int,
    proto: String,
    /** cam · room */
    val role: String,
    /** role = cam 일 때 카메라 번호 */
    val camera: Int,
    private val deviceId: String,
    private val clock: () -> Long,
    private val onAudio: (src: Long, seq: Int, aux: Int, pcm: ShortArray, now: Long) -> Unit,
) {
    companion object {
        /** 서버 응답(퐁)이 이 시간 없으면 다시 참여 */
        const val REJOIN_SILENT_MS = 10_000L
        private const val REJOIN_RETRY_MS = 5_000L
        private const val JOIN_RETRY_MS = 3_000L
        /** 이 시간 안에 퐁이 왔으면 "연결됨" */
        const val CONNECTED_MS = 3_000L
    }

    @Volatile private var host = host
    @Volatile private var port = port
    @Volatile private var proto = proto

    @Volatile
    var running = false
        private set
    @Volatile private var socket: DatagramSocket? = null
    private var thread: Thread? = null
    private val http = Executors.newSingleThreadExecutor { r -> Thread(r, "camcue-ic-http").apply { isDaemon = true } }
    private val joining = AtomicBoolean(false)

    @Volatile private var token = 0L
    @Volatile
    var memberId = -1L
        private set
    @Volatile private var udpAddr: InetSocketAddress? = null
    @Volatile
    var joined = false
        private set
    @Volatile private var joinedAt = 0L
    @Volatile private var lastPongAt = 0L
    @Volatile private var lastJoinAt = 0L
    @Volatile
    var rttMs = -1
        private set
    /** 화면에 보일 문제 한 줄 (없으면 null) */
    @Volatile
    var error: String? = null
        private set
    /** 참여한 횟수 (다시 참여 확인용) */
    @Volatile
    var joinCount = 0
        private set

    private val pingSentAt = LongArray(16)
    private var pingSeq = 0
    private var txSeq = 0
    private val txBuf = ByteArray(IcProtocol.HEADER_BYTES + IcProtocol.MAX_PAYLOAD)

    fun start() {
        if (running) return
        running = true
        // 소켓은 네트워크 스레드에서 연다 (안드로이드 메인 스레드에서 네트워크 금지)
        thread = Thread({
            val sock = try {
                DatagramSocket().apply { soTimeout = 200 }
            } catch (e: Exception) {
                error = "UDP 를 열 수 없습니다: ${e.message}"
                null
            }
            if (sock != null) {
                socket = sock
                if (running) netLoop(sock) else sock.close()
            }
        }, "camcue-ic-net").apply {
            isDaemon = true
            start()
        }
        requestJoin(null)
    }

    /** 0.2초 안에 끝남. 퇴장 알림은 HTTP 스레드에서 */
    fun stop() {
        if (!running) return
        running = false
        val tok = token
        val base = baseUrl()
        joined = false
        socket?.close()
        thread?.join(500)
        thread = null
        if (tok != 0L) {
            try {
                http.execute { leave(base, tok) }
            } catch (_: Exception) {
            }
        }
        http.shutdown()
    }

    fun setServer(host: String, port: Int, proto: String) {
        if (host == this.host && port == this.port && proto == this.proto) return
        this.host = host
        this.port = port
        this.proto = proto
        requestJoin("서버 주소가 바뀌어 다시 참여하는 중…")
    }

    fun isConnected(now: Long = clock()): Boolean =
        joined && lastPongAt > 0 && lastPongAt >= joinedAt && now - lastPongAt < CONNECTED_MS

    /** 소리 한 조각 보내기 (마이크 스레드). start = 말하기 시작 첫 조각. 참여 전이면 false */
    fun sendAudio(pcm: ShortArray, samples: Int, target: Int, start: Boolean): Boolean {
        val addr = udpAddr
        val sock = socket
        if (!joined || addr == null || sock == null) return false
        val aux = (IcProtocol.normalizeTarget(target) and 0xff) or (if (start) IcProtocol.FLAG_START else 0)
        val len = IcProtocol.encodeAudio(txBuf, token, txSeq, aux, pcm, samples)
        txSeq = (txSeq + 1) and 0xffff
        return try {
            sock.send(DatagramPacket(txBuf, len, addr))
            true
        } catch (_: IOException) {
            false // 와이파이 끊김 — 다음 조각에서 다시
        }
    }

    private fun baseUrl() = "$proto://$host:$port"

    // ── 참여 (HTTP) ──
    private fun requestJoin(reason: String?) {
        if (!running) return
        lastJoinAt = clock()
        if (!joining.compareAndSet(false, true)) return
        joined = false
        if (reason != null) error = reason
        try {
            http.execute {
                try {
                    while (running && !joinOnce()) Thread.sleep(JOIN_RETRY_MS)
                } catch (_: InterruptedException) {
                } finally {
                    joining.set(false)
                }
            }
        } catch (_: Exception) {
            joining.set(false) // 이미 끝난 연결
        }
    }

    private fun joinOnce(): Boolean {
        val base = baseUrl()
        val reqHost = host
        return try {
            val body = JSONObject().put("role", role).put("device", deviceId)
            if (role == "cam") body.put("camera", camera)
            val (code, json) = postJson("$base/api/intercom/join", body, 3000)
            if (code != 200 || json == null) {
                error = if (code == 404) "이 캠큐 서버는 인터컴을 지원하지 않습니다 — PC 의 캠큐를 업데이트하세요"
                else json?.optString("error")?.takeIf { it.isNotEmpty() } ?: "인터컴 참여 실패 (HTTP $code) — 다시 시도 중"
                return false
            }
            val addr = InetSocketAddress(InetAddress.getByName(reqHost), json.getInt("udpPort"))
            val tok = json.getLong("token")
            if (!running) {
                leave(base, tok)
                return true
            }
            token = tok
            memberId = json.getLong("id")
            udpAddr = addr
            joinedAt = clock()
            lastJoinAt = joinedAt
            joined = true
            joinCount++
            error = null
            true
        } catch (_: Exception) {
            error = "인터컴 서버에 연결할 수 없습니다 — 다시 시도 중"
            false
        }
    }

    private fun leave(base: String, tok: Long) {
        try {
            postJson("$base/api/intercom/leave", JSONObject().put("token", tok), 1500)
        } catch (_: Exception) {
        }
    }

    private fun postJson(url: String, body: JSONObject, timeoutMs: Int): Pair<Int, JSONObject?> {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() }
            val json = try {
                text?.let { JSONObject(it) }
            } catch (_: Exception) {
                null
            }
            return code to json
        } finally {
            conn.disconnect()
        }
    }

    // ── 받기 · 핑 ──
    private fun netLoop(sock: DatagramSocket) {
        val buf = ByteArray(2048)
        val pkt = DatagramPacket(buf, buf.size)
        val ping = ByteArray(IcProtocol.HEADER_BYTES)
        var lastPing = 0L
        try {
            while (running) {
                val now = clock()
                val addr = udpAddr
                if (joined && addr != null) {
                    if (now - lastPing >= IcProtocol.PING_MS) {
                        lastPing = now
                        IcProtocol.writeHeader(ping, IcProtocol.PING, token, pingSeq, 0)
                        pingSentAt[pingSeq and 15] = now
                        pingSeq = (pingSeq + 1) and 0xffff
                        try {
                            sock.send(DatagramPacket(ping, ping.size, addr))
                        } catch (_: IOException) {
                        }
                    }
                    if (now - maxOf(lastPongAt, joinedAt) > REJOIN_SILENT_MS && now - lastJoinAt > REJOIN_RETRY_MS) {
                        requestJoin("인터컴 서버 응답 없음 — 다시 참여하는 중…")
                    }
                }
                try {
                    pkt.length = buf.size
                    sock.receive(pkt)
                } catch (_: SocketTimeoutException) {
                    continue
                } catch (_: IOException) {
                    if (!running) break
                    Thread.sleep(200)
                    continue
                }
                // 서버가 아닌 곳에서 온 패킷은 무시
                if (addr == null || pkt.address != addr.address) continue
                val h = IcProtocol.readHeader(buf, pkt.length) ?: continue
                val t = clock()
                when (h.type) {
                    IcProtocol.PONG -> if (h.key == memberId) {
                        lastPongAt = t
                        val sent = pingSentAt[h.seq and 15]
                        if (sent > 0) rttMs = (t - sent).toInt()
                    }
                    IcProtocol.REJOIN -> if (h.key == token) requestJoin("서버가 다시 시작되어 다시 참여하는 중…")
                    IcProtocol.AUDIO -> {
                        val bytes = pkt.length - IcProtocol.HEADER_BYTES
                        if (IcProtocol.validPayload(bytes) && h.key != memberId) {
                            onAudio(h.key, h.seq, h.aux, IcProtocol.decodePcm(buf, pkt.length), t)
                        }
                    }
                }
            }
        } catch (_: InterruptedException) {
        } finally {
            sock.close()
        }
    }
}
