// 인터컴 중계: 실제 UDP 소켓(폰 앱 흉내)과 웹소켓(방송실 PC 화면 흉내)으로 확인
import { createSocket, type Socket } from 'node:dgram';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  IC_AUDIO,
  IC_FLAG_PRIVATE,
  IC_FLAG_START,
  IC_HEADER_BYTES,
  IC_PING,
  IC_PONG,
  IC_REJOIN,
  IC_TARGET_ROOM,
  decodeHeader,
  encodePacket,
  seqAfter,
  type IcHeader,
  type IntercomServerMessage,
  type IntercomStatus,
} from '../src/shared/intercom';
import type { ServerMessage } from '../src/shared/protocol';
import { createAccessPolicy } from '../src/server/access';
import { buildApp } from '../src/server/app';
import { DisabledAtemAdapter } from '../src/server/atem';
import { IntercomHub } from '../src/server/intercom';
import { ServiceRepo } from '../src/server/repo';
import { ShowRuntime } from '../src/server/runtime';
import { ManualTimecodeSource } from '../src/server/timecode';
import { createTestDb } from './helpers/db';

const db = createTestDb();
const repo = new ServiceRepo(db.prisma);
const runtime = new ShowRuntime({ atem: new DisabledAtemAdapter(), timecode: new ManualTimecodeSource() });
let hub: IntercomHub;
let app: FastifyInstance;
let base: string;
let udpPort: number;
const cleanups: Array<() => unknown> = [];

beforeAll(async () => {
  hub = new IntercomHub({ memberTimeoutMs: 600, apiPttMaxMs: 400 });
  // 기본 권한: 이 PC(loopback)만 제어 — 폰의 참여는 PIN 없이 되어야 한다
  app = await buildApp({ repo, runtime, intercom: hub, access: createAccessPolicy(undefined) });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  udpPort = await hub.start(0);
});
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});
afterAll(async () => {
  runtime.stop();
  await hub.stop();
  await app.close();
  await db.cleanup();
});

const pcm = (n = 320, v = 1000) => {
  const a = new Int16Array(n).fill(v);
  return new Uint8Array(a.buffer);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(get: () => T | undefined | null | false, what: string, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await wait(10);
  }
}

/** 폰 앱 흉내: HTTP 로 참여 후 UDP 로 핑·소리 */
async function phone(body: Record<string, unknown>, remoteAddress = '192.168.0.50') {
  const res = await app.inject({ method: 'POST', url: '/api/intercom/join', payload: body, remoteAddress });
  expect(res.statusCode).toBe(200);
  const join = res.json() as { id: number; token: number; udpPort: number; name: string };
  const sock: Socket = createSocket('udp4');
  const inbox: Array<{ h: IcHeader; payload: Buffer }> = [];
  sock.on('message', (msg) => {
    const h = decodeHeader(msg);
    if (h) inbox.push({ h, payload: msg.subarray(IC_HEADER_BYTES) });
  });
  await new Promise<void>((r) => sock.bind(0, '127.0.0.1', () => r()));
  const send = (h: Partial<IcHeader>, payload?: Uint8Array) =>
    new Promise<void>((r) => sock.send(encodePacket({ type: IC_AUDIO, key: join.token, seq: 0, aux: 0, ...h }, payload), join.udpPort, '127.0.0.1', () => r()));
  const p = { join, sock, inbox, send, audio: () => inbox.filter((m) => m.h.type === IC_AUDIO) };
  cleanups.push(() => new Promise<void>((r) => sock.close(() => r())));
  // 핑으로 주소 등록 → 퐁 확인
  await send({ type: IC_PING, seq: 7 });
  const pong = await until(() => inbox.find((m) => m.h.type === IC_PONG), 'pong');
  expect(pong.h.key).toBe(join.id);
  expect(pong.h.seq).toBe(7);
  return p;
}

/** 방송실 PC 화면 흉내: /ws/intercom */
async function panel(hello: Record<string, unknown> = { type: 'hello', role: 'room' }) {
  const ws = new WebSocket(`ws://${base}/ws/intercom`);
  const json: IntercomServerMessage[] = [];
  const audio: Array<{ h: IcHeader; payload: Buffer }> = [];
  ws.on('message', (data, isBinary) => {
    const buf = data as Buffer;
    if (isBinary) {
      const h = decodeHeader(buf);
      if (h) audio.push({ h, payload: buf.subarray(IC_HEADER_BYTES) });
    } else json.push(JSON.parse(buf.toString()));
  });
  await new Promise((r, j) => ws.once('open', r).once('error', j));
  cleanups.push(() => ws.close());
  ws.send(JSON.stringify(hello));
  const welcome = await until(() => json.find((m) => m.type === 'welcome'), 'welcome');
  const send = (h: Partial<IcHeader>, payload?: Uint8Array) => ws.send(encodePacket({ type: IC_AUDIO, key: 0, seq: 0, aux: 0, ...h }, payload));
  return { ws, json, audio, send, id: (welcome as { id: number }).id, msg: (m: unknown) => ws.send(JSON.stringify(m)) };
}

describe('인터컴 패킷', () => {
  it('머리 쓰기·읽기, 일련번호 비교(넘어감 포함)', () => {
    const p = encodePacket({ type: IC_AUDIO, key: 0xdeadbeef, seq: 65535, aux: 3 }, pcm(4));
    expect(p.byteLength).toBe(IC_HEADER_BYTES + 8);
    expect(decodeHeader(p)).toEqual({ type: IC_AUDIO, key: 0xdeadbeef, seq: 65535, aux: 3 });
    expect(decodeHeader(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(decodeHeader(new Uint8Array(12))).toBeNull();
    expect(seqAfter(0, 65535)).toBe(true);
    expect(seqAfter(65535, 0)).toBe(false);
    expect(seqAfter(5, 5)).toBe(false);
  });
});

describe('인터컴 중계', () => {
  it('파티라인: 폰 소리는 보낸 폰을 뺀 전원(다른 폰·PC 화면)에게 그대로', async () => {
    const cam1 = await phone({ role: 'cam', camera: 1 });
    const cam2 = await phone({ role: 'cam', camera: 2 });
    const room = await panel();
    await cam1.send({ seq: 10, aux: IC_FLAG_START }, pcm(320, 1234));
    const got = await until(() => cam2.audio()[0], 'cam2 audio');
    // 말 시작 표시는 그대로 전달
    expect(got.h).toEqual({ type: IC_AUDIO, key: cam1.join.id, seq: 10, aux: IC_FLAG_START });
    expect(new Int16Array(new Uint8Array(got.payload).buffer)[5]).toBe(1234);
    const atRoom = await until(() => room.audio[0], 'room audio');
    expect(atRoom.h.key).toBe(cam1.join.id);
    await wait(50);
    expect(cam1.audio()).toHaveLength(0);
  });

  it('PC 화면 소리도 모든 폰에게, 자기 자신에게는 안 돌아옴', async () => {
    const cam1 = await phone({ role: 'cam', camera: 1 });
    const room = await panel();
    room.send({ seq: 3 }, pcm());
    const got = await until(() => cam1.audio()[0], 'cam1 audio');
    expect(got.h.key).toBe(room.id);
    await wait(50);
    expect(room.audio).toHaveLength(0);
  });

  it('개별 호출: 방송실 → CAM 2 는 CAM 2 폰(나에게만 표시)과 다른 방송실만 듣는다', async () => {
    const cam1 = await phone({ role: 'cam', camera: 1 });
    const cam2 = await phone({ role: 'cam', camera: 2 });
    const room = await panel();
    const room2 = await phone({ role: 'room' });
    room.send({ seq: 1, aux: 2 | IC_FLAG_START }, pcm());
    room.send({ seq: 2, aux: 2 }, pcm());
    const got = await until(() => cam2.audio()[1], 'cam2 private');
    expect(cam2.audio()[0].h.aux).toBe(IC_FLAG_PRIVATE | IC_FLAG_START);
    expect(got.h.aux).toBe(IC_FLAG_PRIVATE);
    // 방송실은 개별 호출도 듣지만 "나에게만" 표시는 없음
    const atRoom2 = await until(() => room2.audio()[0], 'room2');
    expect(atRoom2.h.aux).toBe(IC_FLAG_START);
    await wait(60);
    expect(cam1.audio()).toHaveLength(0);
  });

  it('방송실만(255): 폰 → 방송실 화면만 듣는다', async () => {
    const cam1 = await phone({ role: 'cam', camera: 1 });
    const cam2 = await phone({ role: 'cam', camera: 2 });
    const room = await panel();
    await cam1.send({ seq: 1, aux: IC_TARGET_ROOM }, pcm());
    await until(() => room.audio[0], 'room');
    await wait(60);
    expect(cam2.audio()).toHaveLength(0);
  });

  it('잘못된 소리 길이(홀수·너무 큼)는 버린다', async () => {
    const cam1 = await phone({ role: 'cam', camera: 1 });
    const cam2 = await phone({ role: 'cam', camera: 2 });
    await cam1.send({ seq: 1 }, new Uint8Array(641));
    await cam1.send({ seq: 2 }, new Uint8Array(4000));
    await cam1.send({ seq: 3 }, pcm());
    const got = await until(() => cam2.audio()[0], 'valid audio');
    expect(got.h.seq).toBe(3);
    await wait(40);
    expect(cam2.audio()).toHaveLength(1);
  });

  it('서버가 모르는 토큰(서버 재시작 등) → 다시 참여 요청', async () => {
    const sock = createSocket('udp4');
    cleanups.push(() => new Promise<void>((r) => sock.close(() => r())));
    const got: IcHeader[] = [];
    sock.on('message', (m) => {
      const h = decodeHeader(m);
      if (h) got.push(h);
    });
    await new Promise<void>((r) => sock.bind(0, '127.0.0.1', () => r()));
    sock.send(encodePacket({ type: IC_PING, key: 424242, seq: 1, aux: 0 }), udpPort, '127.0.0.1');
    const h = await until(() => got[0], 'rejoin');
    expect(h).toMatchObject({ type: IC_REJOIN, key: 424242 });
  });

  it('핑이 끊긴 폰은 정리되고, 같은 기기가 다시 참여하면 이전 참여를 지운다', async () => {
    const a = await phone({ role: 'cam', camera: 3, device: 'dev-a' });
    expect(hub.status().members.some((m) => m.id === a.join.id)).toBe(true);
    const b = await phone({ role: 'cam', camera: 4, device: 'dev-a' });
    const ids = hub.status().members.map((m) => m.id);
    expect(ids).toContain(b.join.id);
    expect(ids).not.toContain(a.join.id);
    // 핑 없이 0.6초 → 정리
    await until(() => !hub.status().members.some((m) => m.id === b.join.id), 'timeout removal', 2000);
  });

  it('카메라 번호 없는 cam 참여는 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/intercom/join', payload: { role: 'cam' }, remoteAddress: '192.168.0.9' });
    expect(res.statusCode).toBe(400);
  });

  it('퇴장', async () => {
    const a = await phone({ role: 'cam', camera: 5 });
    const res = await app.inject({ method: 'POST', url: '/api/intercom/leave', payload: { token: a.join.token }, remoteAddress: '192.168.0.50' });
    expect(res.json()).toEqual({ ok: true });
    expect(hub.status().members.some((m) => m.id === a.join.id)).toBe(false);
  });
});

describe('스트림덱 PTT (POST /api/intercom/ptt)', () => {
  const ptt = (payload: unknown, remoteAddress = '127.0.0.1') => app.inject({ method: 'POST', url: '/api/intercom/ptt', payload: payload as object, remoteAddress });

  it('마이크를 켠 방송실 화면이 없으면 409', async () => {
    await panel(); // 마이크 안 켬
    const res = await ptt({ on: true });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('방송실 인터컴 화면');
  });

  it('다른 기기에서는 PIN 규칙을 따른다 (참여와 달리)', async () => {
    const res = await ptt({ on: true }, '192.168.0.77');
    expect(res.statusCode).toBe(403);
  });

  it('누름/뗌 → 마지막으로 마이크를 켠 화면에 전달, 상태에도 표시', async () => {
    const p1 = await panel();
    const p2 = await panel();
    p1.msg({ type: 'mic', on: true });
    p2.msg({ type: 'mic', on: true });
    await until(() => hub.status().pttPanel === p2.id, 'ptt panel = p2');
    let res = await ptt({ on: true, target: 3 });
    expect(res.json()).toMatchObject({ ok: true, on: true, target: 3, panel: '방송실 PC' });
    await until(() => p2.json.find((m) => m.type === 'ptt' && m.on), 'ptt on at p2');
    expect(p1.json.some((m) => m.type === 'ptt')).toBe(false);
    expect(hub.status().apiPtt).toEqual({ on: true, target: 3 });
    res = await ptt({ on: false });
    expect(res.json().on).toBe(false);
    await until(() => p2.json.find((m) => m.type === 'ptt' && !m.on), 'ptt off');
    expect(hub.status().apiPtt).toBeNull();
    // 이 화면으로 가져오기
    p1.msg({ type: 'claim-ptt' });
    await until(() => hub.status().pttPanel === p1.id, 'claim');
    // 받는 화면이 마이크를 끄면 남은 화면으로
    p1.msg({ type: 'mic', on: false });
    await until(() => hub.status().pttPanel === p2.id, 'fallback to p2');
  });

  it('토글 → 켜짐 유지, 다시 토글하면 꺼짐', async () => {
    const p = await panel();
    p.msg({ type: 'mic', on: true });
    await until(() => hub.status().pttPanel === p.id, 'ptt panel');
    expect((await ptt({ toggle: true })).json().on).toBe(true);
    await wait(500); // 토글은 자동으로 꺼지지 않음 (누름 자동 해제 400ms 보다 길게)
    expect(hub.status().apiPtt).not.toBeNull();
    expect((await ptt({ toggle: true })).json().on).toBe(false);
    expect(hub.status().apiPtt).toBeNull();
  });

  it('누름 후 떼기 신호가 안 오면 자동으로 끔 (Companion 끊김 대비)', async () => {
    const p = await panel();
    p.msg({ type: 'mic', on: true });
    await until(() => hub.status().pttPanel === p.id, 'ptt panel');
    await ptt({ on: true });
    await until(() => p.json.filter((m) => m.type === 'ptt').length === 2, 'auto release', 2000);
    expect(p.json.filter((m) => m.type === 'ptt').map((m) => (m as { on: boolean }).on)).toEqual([true, false]);
    expect(hub.status().apiPtt).toBeNull();
  });

  it('on/toggle 없으면 400', async () => {
    expect((await ptt({})).statusCode).toBe(400);
  });
});

describe('화면 상태 (/ws 로 인터컴 상태 알림)', () => {
  it('접속하면 인터컴 상태, 말하면 talking 표시 후 잠시 뒤 꺼짐', async () => {
    const ws = new WebSocket(`ws://${base}/ws`);
    const inbox: ServerMessage[] = [];
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    await new Promise((r, j) => ws.once('open', r).once('error', j));
    cleanups.push(() => ws.close());
    const latest = () => [...inbox].reverse().find((m) => m.type === 'intercom') as (IntercomStatus & { type: 'intercom' }) | undefined;
    await until(() => latest(), 'initial intercom status');
    const cam = await phone({ role: 'cam', camera: 6 });
    await until(() => latest()?.members.some((m) => m.id === cam.join.id), 'member listed');
    for (let i = 0; i < 3; i++) await cam.send({ seq: i, aux: 0 }, pcm());
    await until(() => latest()?.members.find((m) => m.id === cam.join.id)?.talking, 'talking');
    await until(() => latest()?.members.find((m) => m.id === cam.join.id)?.talking === false, 'talking off', 2000);
    expect(latest()!.udp).toBe(true);
  });
});
