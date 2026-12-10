package com.camcue.app

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 서버·웹(src/shared/intercom.ts encodePacket)과 같은 바이트를 만드는지 — 기준값은 TS 로 만든 것 */
class IcProtocolTest {
    private fun hex(b: ByteArray, len: Int = b.size) = b.take(len).joinToString("") { "%02x".format(it) }

    @Test
    fun audioPacketMatchesServerBytes() {
        val pcm = shortArrayOf(1, -2, 0x1234, Short.MIN_VALUE, Short.MAX_VALUE)
        val out = ByteArray(64)
        val len = IcProtocol.encodeAudio(out, 0xdeadbeefL, 513, 0x103, pcm, pcm.size)
        assertEquals("43490101deadbeef020101030100feff34120080ff7f", hex(out, len))
    }

    @Test
    fun pingPacketMatchesServerBytes() {
        val out = ByteArray(IcProtocol.HEADER_BYTES)
        IcProtocol.writeHeader(out, IcProtocol.PING, 4_000_000_000L, 65535, 0)
        assertEquals("43490102ee6b2800ffff0000", hex(out))
    }

    @Test
    fun headerRoundTrip() {
        val out = ByteArray(IcProtocol.HEADER_BYTES)
        IcProtocol.writeHeader(out, IcProtocol.AUDIO, 0xfffffffeL, 0xabcd, IcProtocol.FLAG_START or 7)
        val h = IcProtocol.readHeader(out, out.size)!!
        assertEquals(IcProtocol.AUDIO, h.type)
        assertEquals(0xfffffffeL, h.key)
        assertEquals(0xabcd, h.seq)
        assertEquals(0x107, h.aux)
    }

    @Test
    fun rejectsForeignPackets() {
        assertNull(IcProtocol.readHeader(ByteArray(11), 11))
        val bad = ByteArray(12)
        IcProtocol.writeHeader(bad, IcProtocol.AUDIO, 1, 1, 0)
        bad[2] = 2 // 버전 다름
        assertNull(IcProtocol.readHeader(bad, bad.size))
    }

    @Test
    fun decodePcmIsLittleEndianSigned() {
        val pcm = shortArrayOf(-1, 300, Short.MIN_VALUE)
        val out = ByteArray(64)
        val len = IcProtocol.encodeAudio(out, 9, 0, 0, pcm, pcm.size)
        assertArrayEquals(pcm, IcProtocol.decodePcm(out, len))
    }

    @Test
    fun seqWrapAndPayloadRules() {
        assertTrue(IcProtocol.seqAfter(0, 65535))
        assertTrue(IcProtocol.seqAfter(5, 3))
        assertFalse(IcProtocol.seqAfter(3, 5))
        assertFalse(IcProtocol.seqAfter(7, 7))
        assertTrue(IcProtocol.validPayload(640))
        assertFalse(IcProtocol.validPayload(0))
        assertFalse(IcProtocol.validPayload(641))
        assertFalse(IcProtocol.validPayload(IcProtocol.MAX_PAYLOAD + 2))
        assertEquals(0, IcProtocol.normalizeTarget(9))
        assertEquals(3, IcProtocol.normalizeTarget(3))
        assertEquals(255, IcProtocol.normalizeTarget(255))
    }
}
