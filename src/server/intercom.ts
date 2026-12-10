// 인터컴 중계 (Wi-Fi 파티라인). 소리를 섞지 않고 보낸 사람을 뺀 참여자에게 그대로 나눠 준다.
//  - 안드로이드 앱: POST /api/intercom/join 으로 토큰·UDP 포트를 받고, 1초마다 핑 + 말할 때 소리 패킷 (UDP)
//  - 방송실 PC 화면(브라우저): /ws/intercom 웹소켓 — JSON 제어 + 바이너리 소리
//  - 스트림덱(Companion): POST /api/intercom/ptt → 마이크를 켠 방송실 PC 화면에 말하기 켜기/끄기 전달
// 패킷 형식·상수는 src/shared/intercom.ts. 섞기·지연 흡수(지터 버퍼)는 받는 쪽(앱·브라우저)이 한다.
import { randomBytes } from 'node:crypto';
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { z } from 'zod';
import { MAX_CAMERA, MIN_CAMERA } from '../shared/types';
import {
  IC_AUDIO,
  IC_FLAG_PRIVATE,
  IC_FLAG_START,
  IC_FRAME_SAMPLES,
  IC_HEADER_BYTES,
  IC_MEMBER_TIMEOUT_MS,
  IC_PING,
  IC_PING_MS,
  IC_PONG,
  IC_REJOIN,
  IC_SAMPLE_RATE,
  IC_TARGET_ALL,
  IC_TARGET_ROOM,
  decodeHeader,
  encodePacket,
  memberName,
  validAudioPayload,
  type IcHeader,
  type IntercomMember,
  type IntercomRole,
  type IntercomServerMessage,
  type IntercomStatus,
} from '../shared/intercom';

export const INTERCOM_WS_PATH = '/ws/intercom';
/** 마지막 소리 후 이 시간까지 "말하는 중"으로 표시 */
const TALK_HOLD_MS = 400;
/** 스트림덱 "누르는 동안" 말하기가 떼기 신호 없이 이어질 때 자동으로 끄는 시간 (Companion 끊김 대비) */
export const API_PTT_MAX_MS = 180_000;
/** 브라우저가 소리를 못 받아 쌓이면(탭 멈춤 등) 그동안 소리는 버린다 (약 1초 분량) */
const WS_MAX_BUFFERED = 64 * 1024;
const TICK_MS = 100;
const WS_HEARTBEAT_MS = 15_000;

export class IntercomError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Member {
  id: number;
  token: number;
  role: IntercomRole;
  camera: number | null;
  name: string;
  via: 'app' | 'web';
  /** 같은 기기가 다시 참여하면 이전 참여를 지운다 (앱 재시작 등) */
  device: string | null;
  udp: { address: string; port: number } | null;
  ws: WebSocket | null;
  lastSeen: number;
  lastAudio: number;
  target: number;
  mic: boolean;
}

export interface IntercomJoinInput {
  role: IntercomRole;
  camera?: number | null;
  device?: string | null;
}

export interface IntercomJoinResult {
  id: number;
  token: number;
  name: string;
  udpPort: number;
  sampleRate: number;
  frameSamples: number;
  pingMs: number;
}

export interface IntercomOptions {
  now?: () => number;
  memberTimeoutMs?: number;
  talkHoldMs?: number;
  apiPttMaxMs?: number;
}

const helloSchema = z.object({
  type: z.literal('hello'),
  role: z.enum(['cam', 'room']),
  camera: z.number().int().min(MIN_CAMERA).max(MAX_CAMERA).nullable().optional(),
  device: z.string().max(64).optional(),
});
const panelMessageSchema = z.discriminatedUnion('type', [
  helloSchema,
  z.object({ type: z.literal('mic'), on: z.boolean() }),
  z.object({ type: z.literal('claim-ptt') }),
]);

/** 대상 값 정리: 0 전체 · 1~8 카메라 · 255 방송실. 그 밖은 전체로 */
export function normalizeTarget(v: number | undefined | null): number {
  if (v === IC_TARGET_ROOM) return IC_TARGET_ROOM;
  if (typeof v === 'number' && Number.isInteger(v) && v >= MIN_CAMERA && v <= MAX_CAMERA) return v;
  return IC_TARGET_ALL;
}

/** 이 참여자가 그 대상에게 간 소리를 듣는가. 방송실은 개별 호출도 모두 듣는다 */
function hears(m: Member, target: number): boolean {
  if (target === IC_TARGET_ALL) return true;
  if (m.role === 'room') return true;
  return target !== IC_TARGET_ROOM && m.camera === target;
}

const asBuffer = (u8: Uint8Array) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
const rawToBuffer = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);

export class IntercomHub extends EventEmitter<{ status: [IntercomStatus] }> {
  private readonly members = new Map<number, Member>();
  private readonly tokens = new Map<number, Member>();
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly alive = new WeakSet<WebSocket>();
  private sock: Socket | null = null;
  private udpPort: number | null = null;
  private nextId = 1;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private lastBeat = 0;
  private pttPanelId: number | null = null;
  private apiPtt: { target: number; timer: ReturnType<typeof setTimeout> | null } | null = null;
  private lastSig = '';
  private readonly rejoinSent = new Map<string, number>();
  private readonly detachers = new Set<() => void>();
  private readonly now: () => number;
  private readonly memberTimeoutMs: number;
  private readonly talkHoldMs: number;
  private readonly apiPttMaxMs: number;

  constructor(opts: IntercomOptions = {}) {
    super();
    this.now = opts.now ?? Date.now;
    this.memberTimeoutMs = opts.memberTimeoutMs ?? IC_MEMBER_TIMEOUT_MS;
    this.talkHoldMs = opts.talkHoldMs ?? TALK_HOLD_MS;
    this.apiPttMaxMs = opts.apiPttMaxMs ?? API_PTT_MAX_MS;
    // PC 화면(웹소켓)은 UDP 와 상관없이 쓸 수 있으므로 시계는 바로 돌린다
    this.ticker = setInterval(() => this.tick(), TICK_MS);
    this.ticker.unref?.();
  }

  /** UDP 열기. 지정 포트(보통 HTTP 와 같은 번호)를 못 쓰면 빈 포트로. 실제 포트를 돌려줌 */
  async start(port: number): Promise<number> {
    if (this.sock) return this.udpPort!;
    const ports = port === 0 ? [0] : [port, 0];
    let last: unknown;
    for (const p of ports) {
      try {
        return await this.bind(p);
      } catch (err) {
        last = err;
      }
    }
    throw last;
  }

  private bind(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const sock = createSocket({ type: 'udp4' });
      sock.once('error', reject);
      sock.on('message', (msg, rinfo) => this.onUdp(msg, rinfo));
      sock.bind(port, '0.0.0.0', () => {
        sock.off('error', reject);
        sock.on('error', () => {}); // 실행 중 보내기 오류(상대 앱 종료 등)는 무시
        this.sock = sock;
        this.udpPort = sock.address().port;
        this.changed();
        resolve(this.udpPort);
      });
    });
  }

  /** HTTP 서버에 /ws/intercom 웹소켓을 붙인다. 떼는 함수를 돌려줌 */
  attach(server: Server): () => void {
    const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if ((req.url ?? '').split('?')[0] !== INTERCOM_WS_PATH) return;
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onPanel(ws));
    };
    server.on('upgrade', onUpgrade);
    const detach = () => {
      server.off('upgrade', onUpgrade);
      this.detachers.delete(detach);
    };
    this.detachers.add(detach);
    return detach;
  }

  async stop(): Promise<void> {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    if (this.apiPtt?.timer) clearTimeout(this.apiPtt.timer);
    this.apiPtt = null;
    for (const d of [...this.detachers]) d();
    for (const m of this.members.values()) m.ws?.terminate();
    this.members.clear();
    this.tokens.clear();
    await new Promise<void>((r) => this.wss.close(() => r()));
    const sock = this.sock;
    this.sock = null;
    this.udpPort = null;
    if (sock) await new Promise<void>((r) => sock.close(() => r()));
  }

  get port(): number | null {
    return this.udpPort;
  }

  // ── 상태 ──
  status(): IntercomStatus {
    const now = this.now();
    const members: IntercomMember[] = [...this.members.values()]
      .sort((a, b) => (a.role === b.role ? (a.camera ?? 0) - (b.camera ?? 0) || a.id - b.id : a.role === 'room' ? -1 : 1))
      .map((m) => ({
        id: m.id,
        role: m.role,
        camera: m.camera,
        name: m.name,
        via: m.via,
        talking: now - m.lastAudio < this.talkHoldMs,
        target: m.target,
        mic: m.mic,
      }));
    return {
      udp: this.sock !== null,
      members,
      pttPanel: this.pttPanelId,
      apiPtt: this.apiPtt ? { on: true, target: this.apiPtt.target } : null,
    };
  }

  /** 바뀐 것이 있으면 status 이벤트 */
  private changed() {
    const s = this.status();
    const sig = JSON.stringify(s);
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this.emit('status', s);
  }

  private tick() {
    const now = this.now();
    for (const m of [...this.members.values()]) {
      if (m.via === 'app' && now - m.lastSeen > this.memberTimeoutMs) this.remove(m);
    }
    for (const [addr, at] of this.rejoinSent) if (now - at > 10_000) this.rejoinSent.delete(addr);
    if (now - this.lastBeat >= WS_HEARTBEAT_MS) {
      this.lastBeat = now;
      for (const m of this.members.values()) {
        const ws = m.ws;
        if (!ws) continue;
        if (!this.alive.has(ws)) {
          ws.terminate();
          continue;
        }
        this.alive.delete(ws);
        ws.ping();
      }
    }
    this.changed();
  }

  // ── 앱 (UDP) ──
  join(input: IntercomJoinInput): IntercomJoinResult {
    if (!this.sock || this.udpPort === null) throw new IntercomError(503, '서버 인터컴(UDP)을 열지 못해 앱이 참여할 수 없습니다 — 캠큐 서버 창의 알림을 확인하세요');
    const role = input.role;
    const camera = role === 'cam' ? (input.camera ?? null) : null;
    if (role === 'cam' && (camera === null || camera < MIN_CAMERA || camera > MAX_CAMERA)) {
      throw new IntercomError(400, `카메라 번호는 ${MIN_CAMERA}~${MAX_CAMERA} 입니다`);
    }
    const device = input.device?.trim() || null;
    if (device) for (const m of [...this.members.values()]) if (m.via === 'app' && m.device === device) this.remove(m, false);
    let token = 0;
    while (token === 0 || this.tokens.has(token)) token = randomBytes(4).readUInt32BE(0);
    const m: Member = {
      id: this.nextId++,
      token,
      role,
      camera,
      name: memberName(role, camera, 'app'),
      via: 'app',
      device,
      udp: null,
      ws: null,
      lastSeen: this.now(),
      lastAudio: 0,
      target: IC_TARGET_ALL,
      mic: false,
    };
    this.members.set(m.id, m);
    this.tokens.set(token, m);
    this.changed();
    return {
      id: m.id,
      token,
      name: m.name,
      udpPort: this.udpPort,
      sampleRate: IC_SAMPLE_RATE,
      frameSamples: IC_FRAME_SAMPLES,
      pingMs: IC_PING_MS,
    };
  }

  leave(token: number): boolean {
    const m = this.tokens.get(token);
    if (!m) return false;
    this.remove(m);
    return true;
  }

  private onUdp(msg: Buffer, rinfo: RemoteInfo) {
    const h = decodeHeader(msg);
    if (!h || (h.type !== IC_AUDIO && h.type !== IC_PING)) return;
    const m = this.tokens.get(h.key);
    if (!m) return this.sendRejoin(rinfo, h.key);
    m.udp = { address: rinfo.address, port: rinfo.port };
    m.lastSeen = this.now();
    if (h.type === IC_PING) {
      this.sock?.send(asBuffer(encodePacket({ type: IC_PONG, key: m.id, seq: h.seq, aux: this.members.size })), rinfo.port, rinfo.address);
      return;
    }
    this.relay(m, h, msg.subarray(IC_HEADER_BYTES));
  }

  /** 서버가 모르는 토큰 (서버 재시작 등) → 다시 참여하라고 알림. 주소마다 1초에 한 번만 */
  private sendRejoin(rinfo: RemoteInfo, token: number) {
    const key = `${rinfo.address}:${rinfo.port}`;
    const now = this.now();
    if (now - (this.rejoinSent.get(key) ?? -Infinity) < 1000) return;
    this.rejoinSent.set(key, now);
    this.sock?.send(asBuffer(encodePacket({ type: IC_REJOIN, key: token, seq: 0, aux: 0 })), rinfo.port, rinfo.address);
  }

  // ── 소리 나눠 주기 ──
  private relay(from: Member, h: IcHeader, payload: Uint8Array) {
    if (!validAudioPayload(payload.byteLength)) return;
    const target = normalizeTarget(h.aux & 0xff);
    const start = h.aux & IC_FLAG_START;
    const now = this.now();
    // 말하기 시작·대상 변경일 때만 상태 알림 (소리 패킷마다 하지 않음). 끝은 tick 이 0.1초 안에 알림
    const newTalk = now - from.lastAudio >= this.talkHoldMs || from.target !== target;
    from.lastAudio = now;
    from.target = target;
    let plain: Buffer | null = null;
    let priv: Buffer | null = null;
    for (const m of this.members.values()) {
      if (m === from || !hears(m, target)) continue;
      const isPrivate = target !== IC_TARGET_ALL && m.role === 'cam';
      const buf = isPrivate
        ? (priv ??= asBuffer(encodePacket({ type: IC_AUDIO, key: from.id, seq: h.seq, aux: IC_FLAG_PRIVATE | start }, payload)))
        : (plain ??= asBuffer(encodePacket({ type: IC_AUDIO, key: from.id, seq: h.seq, aux: start }, payload)));
      this.deliver(m, buf);
    }
    if (newTalk) this.changed();
  }

  private deliver(m: Member, buf: Buffer) {
    if (m.via === 'app') {
      if (m.udp && this.sock) this.sock.send(buf, m.udp.port, m.udp.address);
      return;
    }
    const ws = m.ws;
    if (ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < WS_MAX_BUFFERED) ws.send(buf, { binary: true });
  }

  // ── 방송실 PC 화면 (웹소켓) ──
  private onPanel(ws: WebSocket) {
    let m: Member | null = null;
    this.alive.add(ws);
    ws.on('pong', () => this.alive.add(ws));
    const reply = (msg: IntercomServerMessage) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));

    ws.on('message', (data, isBinary) => {
      this.alive.add(ws);
      if (isBinary) {
        if (!m) return;
        const buf = rawToBuffer(data);
        const h = decodeHeader(buf);
        if (!h || h.type !== IC_AUDIO) return;
        m.lastSeen = this.now();
        this.relay(m, h, buf.subarray(IC_HEADER_BYTES));
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(rawToBuffer(data).toString('utf8'));
      } catch {
        return reply({ type: 'error', message: 'JSON 형식이 아닙니다' });
      }
      const parsed = panelMessageSchema.safeParse(json);
      if (!parsed.success) return reply({ type: 'error', message: '알 수 없는 메시지' });
      const msg = parsed.data;
      if (msg.type === 'hello') {
        if (m) return;
        const camera = msg.role === 'cam' ? (msg.camera ?? null) : null;
        if (msg.role === 'cam' && camera === null) return reply({ type: 'error', message: '카메라 번호가 필요합니다' });
        const device = msg.device?.trim() || null;
        // 같은 브라우저 화면이 다시 붙으면(새로 고침·재연결) 이전 것을 정리
        if (device) for (const old of [...this.members.values()]) if (old.via === 'web' && old.device === device) this.remove(old, false);
        m = {
          id: this.nextId++,
          token: 0,
          role: msg.role,
          camera,
          name: memberName(msg.role, camera, 'web'),
          via: 'web',
          device,
          udp: null,
          ws,
          lastSeen: this.now(),
          lastAudio: 0,
          target: IC_TARGET_ALL,
          mic: false,
        };
        this.members.set(m.id, m);
        reply({ type: 'welcome', id: m.id, name: m.name, sampleRate: IC_SAMPLE_RATE, frameSamples: IC_FRAME_SAMPLES });
        this.changed();
        return;
      }
      if (!m) return reply({ type: 'error', message: '먼저 hello 를 보내세요' });
      if (msg.type === 'mic') {
        m.mic = msg.on;
        if (msg.on) this.setPttPanel(m.id);
        else if (this.pttPanelId === m.id) this.setPttPanel(this.latestMicPanel()?.id ?? null);
        this.changed();
      } else if (msg.type === 'claim-ptt') {
        if (!m.mic) return reply({ type: 'error', message: '마이크를 켠 화면만 스트림덱 PTT 를 받을 수 있습니다' });
        this.setPttPanel(m.id);
        this.changed();
      }
    });
    ws.on('close', () => {
      if (m && this.members.get(m.id) === m) this.remove(m);
    });
    ws.on('error', () => {});
  }

  private latestMicPanel(): Member | null {
    let best: Member | null = null;
    for (const m of this.members.values()) if (m.via === 'web' && m.mic && m.ws && (!best || m.id > best.id)) best = m;
    return best;
  }

  /** 스트림덱 PTT 를 받는 화면 바꾸기. 말하기가 켜져 있었으면 이전 화면은 끄고 상태도 끔 */
  private setPttPanel(id: number | null) {
    if (this.pttPanelId === id) return;
    if (this.apiPtt) {
      const old = this.pttPanelId === null ? null : this.members.get(this.pttPanelId);
      this.sendPtt(old ?? null, false, IC_TARGET_ALL);
      this.clearApiPtt();
    }
    this.pttPanelId = id;
  }

  private clearApiPtt() {
    if (this.apiPtt?.timer) clearTimeout(this.apiPtt.timer);
    this.apiPtt = null;
  }

  private sendPtt(m: Member | null, on: boolean, target: number) {
    const ws = m?.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ptt', on, target } satisfies IntercomServerMessage));
  }

  private remove(m: Member, notify = true) {
    this.members.delete(m.id);
    if (m.token) this.tokens.delete(m.token);
    if (m.ws && m.ws.readyState === WebSocket.OPEN) m.ws.close();
    if (this.pttPanelId === m.id) {
      this.clearApiPtt();
      this.pttPanelId = this.latestMicPanel()?.id ?? null;
    }
    if (notify) this.changed();
  }

  // ── 스트림덱 (Companion) ──
  /**
   * on: 누름(true)/뗌(false) · toggle: 누를 때마다 켜기/끄기 · target: 0 전체, 1~8 카메라.
   * 마이크를 켠 방송실 PC 화면이 없으면 409
   */
  ptt(input: { on?: boolean; toggle?: boolean; target?: number }): { on: boolean; target: number; panel: string } {
    const panel = this.pttPanelId === null ? null : (this.members.get(this.pttPanelId) ?? null);
    if (!panel || !panel.mic) {
      throw new IntercomError(409, '마이크를 켠 방송실 인터컴 화면이 없습니다 — 캠큐 PC 브라우저의 디렉터(또는 /intercom) 화면에서 인터컴을 켜세요');
    }
    const on = input.toggle ? this.apiPtt === null : input.on === true;
    const target = normalizeTarget(input.target);
    this.clearApiPtt();
    if (on) {
      const latch = input.toggle === true;
      const timer = latch
        ? null
        : setTimeout(() => {
            if (!this.apiPtt) return;
            this.clearApiPtt();
            this.sendPtt(this.pttPanelId === null ? null : (this.members.get(this.pttPanelId) ?? null), false, IC_TARGET_ALL);
            this.changed();
          }, this.apiPttMaxMs);
      timer?.unref?.();
      this.apiPtt = { target, timer };
    }
    this.sendPtt(panel, on, target);
    this.changed();
    return { on, target, panel: panel.name };
  }
}

// ── HTTP API ──
const joinSchema = z.object({
  role: z.enum(['cam', 'room']),
  camera: z.number().int().min(MIN_CAMERA).max(MAX_CAMERA).nullable().optional(),
  device: z.string().max(64).optional(),
});
const leaveSchema = z.object({ token: z.number().int().min(1).max(0xffffffff) });
const pttSchema = z
  .object({
    on: z.boolean().optional(),
    toggle: z.boolean().optional(),
    target: z.number().int().min(0).max(255).optional(),
  })
  .refine((b) => b.on !== undefined || b.toggle === true, { message: 'on(true/false) 또는 toggle: true 가 필요합니다' });

/** 앱이 참여·퇴장할 때는 제어 PIN 이 필요 없다 (카메라맨 폰). 스트림덱 PTT 는 PIN 규칙을 따름 */
export const INTERCOM_OPEN_POSTS: ReadonlySet<string> = new Set(['/api/intercom/join', '/api/intercom/leave']);

export function registerIntercomRoutes(app: FastifyInstance, hub: IntercomHub) {
  const fail = (reply: FastifyReply, err: unknown) => {
    if (err instanceof IntercomError) return reply.status(err.status).send({ error: err.message });
    throw err;
  };
  const body = <T>(schema: z.ZodType<T>, raw: unknown, reply: FastifyReply): T | null => {
    const r = schema.safeParse(raw ?? {});
    if (r.success) return r.data;
    void reply.status(400).send({ error: r.error.issues.map((i) => `${i.path.join('.') || '요청'}: ${i.message}`).join(', ') });
    return null;
  };

  app.get('/api/intercom', async () => hub.status());

  app.post('/api/intercom/join', async (req, reply) => {
    const b = body(joinSchema, req.body, reply);
    if (!b) return reply;
    try {
      return hub.join(b);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/intercom/leave', async (req, reply) => {
    const b = body(leaveSchema, req.body, reply);
    if (!b) return reply;
    return { ok: hub.leave(b.token) };
  });

  app.post('/api/intercom/ptt', async (req, reply) => {
    const b = body(pttSchema, req.body, reply);
    if (!b) return reply;
    try {
      return { ok: true, ...hub.ptt(b) };
    } catch (err) {
      return fail(reply, err);
    }
  });
}
