package com.camcue.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList

/**
 * 앱의 인터컴 네트워크(IcClient) 시험.
 *  - 오류 처리: 서버 없이 (가짜 HTTP 서버 · 닫힌 포트)
 *  - 실제 캠큐 서버와 붙여 보기: 서버가 떠 있을 때만 — CAMCUE_IC_URL=http://127.0.0.1:38181 gradle testDebugUnitTest
 */
class IcClientTest {
    private class Rx(val src: Long, val seq: Int, val aux: Int, val samples: Int, val first: Short)

    private fun clock() = System.nanoTime() / 1_000_000

    private fun client(base: String, role: String, cam: Int, device: String, rx: MutableList<Rx> = CopyOnWriteArrayList()): IcClient {
        val u = URL(base)
        return IcClient(u.host, u.port, u.protocol, role, cam, device, ::clock) { src, seq, aux, pcm, _ ->
            rx += Rx(src, seq, aux, pcm.size, pcm[0])
        }
    }

    private fun waitFor(ms: Long, cond: () -> Boolean): Boolean {
        val end = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < end) {
            if (cond()) return true
            Thread.sleep(20)
        }
        return cond()
    }

    // ── 오류 처리 (서버 없이) ──
    /** 무엇을 요청하든 같은 응답을 주는 아주 작은 HTTP 서버 (단위 시험은 android.jar 위에서 돌아 JDK 의 HttpServer 를 못 씀) */
    private class FakeHttp(code: Int, body: String) {
        private val server = ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))
        val port: Int get() = server.localPort

        init {
            val b = body.toByteArray()
            Thread {
                while (!server.isClosed) {
                    try {
                        server.accept().use { sock ->
                            val input = sock.getInputStream().bufferedReader()
                            var len = 0
                            while (true) {
                                val line = input.readLine() ?: break
                                if (line.isEmpty()) break
                                if (line.lowercase().startsWith("content-length:")) len = line.substringAfter(':').trim().toInt()
                            }
                            repeat(len) { input.read() }
                            val head = "HTTP/1.1 $code X\r\nContent-Type: application/json\r\nContent-Length: ${b.size}\r\nConnection: close\r\n\r\n"
                            sock.getOutputStream().apply {
                                write(head.toByteArray())
                                write(b)
                                flush()
                            }
                        }
                    } catch (_: Exception) {
                        // 닫힘
                    }
                }
            }.apply {
                isDaemon = true
                start()
            }
        }

        fun stop() = server.close()
    }

    private fun fakeHttp(code: Int, body: String) = FakeHttp(code, body)

    @Test
    fun oldServerWithoutIntercomSaysUpdate() {
        val s = fakeHttp(404, "{\"message\":\"Route POST:/api/intercom/join not found\"}")
        val c = client("http://127.0.0.1:${s.port}", "cam", 1, "t-404")
        try {
            c.start()
            assertTrue(waitFor(3000) { c.error != null })
            assertTrue(c.error!!, c.error!!.contains("업데이트"))
            assertFalse(c.joined)
        } finally {
            c.stop()
            s.stop()
        }
    }

    @Test
    fun serverErrorMessageIsShown() {
        val s = fakeHttp(503, "{\"error\":\"서버 인터컴(UDP)을 열지 못해 앱이 참여할 수 없습니다\"}")
        val c = client("http://127.0.0.1:${s.port}", "cam", 2, "t-503")
        try {
            c.start()
            assertTrue(waitFor(3000) { c.error != null })
            assertEquals("서버 인터컴(UDP)을 열지 못해 앱이 참여할 수 없습니다", c.error)
        } finally {
            c.stop()
            s.stop()
        }
    }

    @Test
    fun unreachableServerKeepsRetrying() {
        // 닫힌 포트: 바로 거절됨 → 오류 표시 후 3초마다 다시
        val probe = ServerSocket(0)
        val port = probe.localPort
        probe.close()
        val c = client("http://127.0.0.1:$port", "room", 0, "t-down")
        try {
            c.start()
            assertTrue(waitFor(3000) { c.error != null })
            assertTrue(c.error!!, c.error!!.contains("연결할 수 없습니다"))
            assertFalse(c.isConnected())
            assertFalse(c.sendAudio(ShortArray(320), 320, 0, true)) // 참여 전에는 보내지 않음
        } finally {
            c.stop()
        }
        assertFalse(c.running)
    }

    // ── 실제 캠큐 서버 ──
    private fun status(base: String): JSONObject = JSONObject(URL("$base/api/intercom").readText())

    private fun memberNames(base: String): Map<Long, String> {
        val list = status(base).getJSONArray("members")
        return (0 until list.length()).associate { list.getJSONObject(it).getLong("id") to list.getJSONObject(it).getString("name") }
    }

    private fun postJoin(base: String, body: String): JSONObject {
        val conn = URL("$base/api/intercom/join").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(body.toByteArray()) }
        return JSONObject(conn.inputStream.bufferedReader().readText())
    }

    @Test
    fun realServerPartyLinePrivateCallRejoinLeave() {
        val base = System.getenv("CAMCUE_IC_URL")
        assumeTrue("CAMCUE_IC_URL 없음 — 실제 서버 시험 건너뜀", base != null)
        base!!
        val tag = System.nanoTime()
        val rxA = CopyOnWriteArrayList<Rx>()
        val rxB = CopyOnWriteArrayList<Rx>()
        val a = client(base, "cam", 1, "test-a-$tag", rxA)
        val b = client(base, "room", 0, "test-b-$tag", rxB)
        a.start()
        b.start()
        try {
            assertTrue("CAM1 연결(퐁)", waitFor(4000) { a.isConnected() })
            assertTrue("방송실 연결(퐁)", waitFor(4000) { b.isConnected() })
            assertTrue("왕복 ${a.rttMs}ms", a.rttMs in 0..500)
            val names = memberNames(base)
            assertEquals("CAM 1", names[a.memberId])
            assertEquals("방송실", names[b.memberId])

            // CAM1 → 전체: 방송실이 받음 (첫 조각 시작 표시 · 번호 연속 · 내용 그대로), 자기 소리는 안 돌아옴
            val pcm = ShortArray(320) { 1234 }
            for (k in 0 until 25) {
                assertTrue(a.sendAudio(pcm, 320, IcProtocol.TARGET_ALL, k == 0))
                Thread.sleep(20)
            }
            assertTrue("방송실이 받은 조각 ${rxB.size}", waitFor(2000) { rxB.size >= 25 })
            Thread.sleep(200)
            assertEquals(25, rxB.size)
            assertTrue(rxB.all { it.src == a.memberId && it.samples == 320 && it.first == 1234.toShort() })
            assertEquals(IcProtocol.FLAG_START, rxB[0].aux and IcProtocol.FLAG_START)
            assertTrue(rxB.drop(1).all { (it.aux and IcProtocol.FLAG_START) == 0 })
            assertEquals((0 until 25).toList(), rxB.map { (it.seq - rxB[0].seq) and 0xffff })
            assertTrue(rxA.isEmpty())

            // 방송실 → CAM1 개별 호출: CAM1 이 "나에게만" 표시로 받음
            for (k in 0 until 10) {
                b.sendAudio(pcm, 320, 1, k == 0)
                Thread.sleep(20)
            }
            assertTrue(waitFor(2000) { rxA.size >= 10 })
            assertTrue(rxA.all { it.src == b.memberId && (it.aux and IcProtocol.FLAG_PRIVATE) != 0 })
            assertEquals(IcProtocol.FLAG_START, rxA[0].aux and IcProtocol.FLAG_START)

            // 방송실 → CAM2 개별 호출: CAM1 은 못 받음
            val before = rxA.size
            for (k in 0 until 5) {
                b.sendAudio(pcm, 320, 2, k == 0)
                Thread.sleep(20)
            }
            Thread.sleep(300)
            assertEquals(before, rxA.size)

            // 서버가 CAM1 을 잊음 (같은 기기 이름으로 다른 참여가 들어와 이전 참여를 지움)
            // → CAM1 의 다음 핑에 서버가 REJOIN → CAM1 이 스스로 다시 참여 (그 참여가 끼어든 참여를 다시 지움)
            val oldId = a.memberId
            val joins = a.joinCount
            val intruder = postJoin(base, "{\"role\":\"cam\",\"camera\":1,\"device\":\"test-a-$tag\"}").getLong("id")
            assertTrue("다시 참여", waitFor(4000) { a.joinCount > joins && a.isConnected() })
            assertNotEquals(oldId, a.memberId)
            val after = memberNames(base)
            assertEquals("CAM 1", after[a.memberId])
            assertFalse("이전 번호 정리", after.containsKey(oldId))
            assertFalse("끼어든 참여 정리", after.containsKey(intruder))

            // 다시 참여한 뒤에도 소리가 오감
            rxB.clear()
            for (k in 0 until 5) {
                a.sendAudio(pcm, 320, IcProtocol.TARGET_ALL, k == 0)
                Thread.sleep(20)
            }
            assertTrue(waitFor(2000) { rxB.size >= 5 })
            assertTrue(rxB.all { it.src == a.memberId })

            // 끄기 → 서버에서 바로 빠짐 (퇴장 알림)
            val id = a.memberId
            a.stop()
            assertTrue("퇴장", waitFor(3000) { !memberNames(base).containsKey(id) })
        } finally {
            a.stop()
            b.stop()
        }
    }
}
