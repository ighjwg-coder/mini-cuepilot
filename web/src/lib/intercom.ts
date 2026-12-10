// 방송실 PC 인터컴 (브라우저). 서버 /ws/intercom 웹소켓으로 소리를 주고받는다.
//  - 오디오 컨텍스트를 16 kHz 로 열어 마이크·스피커 변환은 브라우저에 맡긴다 (따로 리샘플 안 함)
//  - 마이크: AudioWorklet 이 20ms(320 샘플)씩 잘라 보냄 → 말하는 중일 때만 서버로
//  - 말하기 = 화면 버튼(누르는 동안·탭 켜기) 또는 스트림덱(서버가 전달) 또는 소리 감지(데스크 마이크)
//  - 받는 소리: 보낸 사람마다 20ms 조각을 시간표에 맞춰 예약 재생 (지연 흡수 60ms~, 끊기면 자동으로 늘림)
// 마이크는 보안 연결(https 또는 http://localhost)에서만 브라우저가 허용한다 → 캠큐 PC 에서 localhost 로 열 것.
// 다른 PC 의 http://IP 화면은 듣기만 가능.
import { useSyncExternalStore } from 'react';
import {
  IC_AUDIO,
  IC_FLAG_PRIVATE,
  IC_FLAG_START,
  IC_FRAME_SAMPLES,
  IC_HEADER_BYTES,
  IC_SAMPLE_RATE,
  IC_TARGET_ALL,
  decodeHeader,
  encodePacket,
  seqAfter,
  type IntercomServerMessage,
} from '@shared/intercom';

const FRAME_SEC = IC_FRAME_SAMPLES / IC_SAMPLE_RATE;
/** 받는 소리 지연 흡수: 시작값 · 최대 · 이보다 많이 쌓이면 버려서 따라잡기 */
const DELAY_MIN = 0.06;
const DELAY_MAX = 0.24;
const DELAY_EXCESS = 0.1;
/** 이 시간 동안 소리가 없으면 그 사람의 말이 끝난 것으로 본다 */
const SPURT_GAP_MS = 400;
/** 소리 감지: 문턱 아래로 이 시간 계속되면 닫힘 · 열릴 때 앞 소리 붙이기(놓치는 첫 음절 방지) */
const GATE_HANGOVER_MS = 500;
const GATE_PREROLL_FRAMES = 3;
/** 받는 소리가 스피커로 다시 들어가 문이 열리는 것 방지: 받는 중에는 문턱을 이만큼 올림 */
const GATE_RX_RAISE_DB = 10;
const LEVEL_UI_MS = 100;

const STORE = 'camcue.intercom.v1';

export type MicState = 'off' | 'starting' | 'on' | 'denied' | 'insecure' | 'error';

export interface DeviceOption {
  id: string;
  label: string;
}

export interface IntercomEngineState {
  /** 사용자가 켰는가 */
  running: boolean;
  /** 서버 연결됨 (welcome 받음) */
  connected: boolean;
  /** 서버가 준 내 참여자 번호 */
  id: number | null;
  mic: MicState;
  micError: string | null;
  /** 브라우저가 소리를 막아 둠 (새로 고침 후 아직 화면을 누르지 않음) */
  suspended: boolean;
  /** 지금 서버로 보내는 중 */
  talking: boolean;
  /** 화면 버튼: 누르는 중 / 탭으로 켜 둠 */
  holding: boolean;
  latched: boolean;
  /** 스트림덱(서버 전달)으로 켬 */
  apiPtt: boolean;
  apiTarget: number;
  gateEnabled: boolean;
  gateOpen: boolean;
  thresholdDb: number;
  /** 화면에서 고른 대상 (0 = 전체, 1~8 = 카메라) */
  target: number;
  /** 지금 보내는 대상 (스트림덱이 다른 대상을 지정하면 그것) */
  sendTarget: number;
  /** 입력 레벨 dBFS */
  levelDb: number;
  /** 듣고 있는 사람 (참여자 id) · 개별 호출 받는 중 */
  hearing: number[];
  hearingPrivate: boolean;
  volume: number;
  inputGain: number;
  inputs: DeviceOption[];
  outputs: DeviceOption[];
  inputId: string;
  outputId: string;
  canSelectOutput: boolean;
  stats: { rx: number; tx: number; late: number; dropped: number; delayMs: number };
}

interface Saved {
  auto?: boolean;
  gateEnabled?: boolean;
  thresholdDb?: number;
  volume?: number;
  inputGain?: number;
  inputId?: string;
  outputId?: string;
}

function load(): Saved {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? '{}') as Saved;
  } catch {
    return {};
  }
}

function save(patch: Partial<Saved>) {
  try {
    localStorage.setItem(STORE, JSON.stringify({ ...load(), ...patch }));
  } catch {
    // 저장 못 해도 이번 화면에서는 동작
  }
}

/** 탭마다 다른 기기 id (새로 고침해도 같음) — 서버가 새로 고침 전 연결을 정리하는 데 씀 */
function tabDevice(): string {
  const key = 'camcue.intercom.device';
  try {
    let v = sessionStorage.getItem(key);
    if (!v) {
      v = `web-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
      sessionStorage.setItem(key, v);
    }
    return v;
  } catch {
    return `web-${Math.random().toString(36).slice(2, 10)}`;
  }
}

const CAPTURE_WORKLET = `
class IcCapture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(${IC_FRAME_SAMPLES}); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      let i = 0;
      while (i < ch.length) {
        const take = Math.min(ch.length - i, ${IC_FRAME_SAMPLES} - this.n);
        this.buf.set(ch.subarray(i, i + take), this.n);
        this.n += take; i += take;
        if (this.n === ${IC_FRAME_SAMPLES}) {
          this.port.postMessage(this.buf, [this.buf.buffer]);
          this.buf = new Float32Array(${IC_FRAME_SAMPLES}); this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('ic-capture', IcCapture);
`;

interface Source {
  next: number;
  expected: number;
  lastRx: number;
  priv: boolean;
}

export class WebIntercom {
  private state: IntercomEngineState;
  private readonly listeners = new Set<() => void>();
  private ctx: AudioContext | null = null;
  private out: GainNode | null = null;
  private ws: WebSocket | null = null;
  private retry = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stream: MediaStream | null = null;
  private micNode: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  /** 마이크 처리 모듈을 이미 넣은 컨텍스트 (같은 컨텍스트에 두 번 넣으면 실패) */
  private workletCtx: AudioContext | null = null;
  private seq = 0;
  /** 다음 보낼 조각이 말 시작인가 */
  private spurtStart = true;
  private gateLastLoud = 0;
  private readonly preroll: Int16Array[] = [];
  private readonly sources = new Map<number, Source>();
  private delay = DELAY_MIN;
  private lastLate = 0;
  private lastLevelUi = 0;
  private hearingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly device = tabDevice();
  private readonly onGesture = () => this.resume();
  private readonly onDeviceChange = () => void this.refreshDevices();

  constructor() {
    const s = load();
    this.state = {
      running: false,
      connected: false,
      id: null,
      mic: 'off',
      micError: null,
      suspended: false,
      talking: false,
      holding: false,
      latched: false,
      apiPtt: false,
      apiTarget: IC_TARGET_ALL,
      gateEnabled: s.gateEnabled ?? false,
      gateOpen: false,
      thresholdDb: s.thresholdDb ?? -40,
      target: IC_TARGET_ALL,
      sendTarget: IC_TARGET_ALL,
      levelDb: -100,
      hearing: [],
      hearingPrivate: false,
      volume: s.volume ?? 1,
      inputGain: s.inputGain ?? 1,
      inputs: [],
      outputs: [],
      inputId: s.inputId ?? '',
      outputId: s.outputId ?? '',
      canSelectOutput: typeof (AudioContext.prototype as { setSinkId?: unknown }).setSinkId === 'function',
      stats: { rx: 0, tx: 0, late: 0, dropped: 0, delayMs: Math.round(DELAY_MIN * 1000) },
    };
  }

  // ── React 연결 ──
  readonly subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  readonly getState = () => this.state;

  private set(patch: Partial<IntercomEngineState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  /** 지난번에 켜 두었는가 (새로 고침 후 자동으로 다시 켜기) */
  get autoStart(): boolean {
    return load().auto === true;
  }

  // ── 켜기 / 끄기 ──
  /** 화면 버튼(사용자 동작) 안에서 부를 것 — 브라우저가 그때만 소리를 허용 */
  async start(): Promise<void> {
    if (this.state.running) {
      this.resume();
      return;
    }
    save({ auto: true });
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate: IC_SAMPLE_RATE, latencyHint: 'interactive' });
    } catch (err) {
      this.set({ mic: 'error', micError: `이 브라우저에서 오디오를 열 수 없습니다 (${(err as Error)?.message ?? err}) — 크롬·엣지를 쓰세요` });
      return;
    }
    this.ctx = ctx;
    this.out = ctx.createGain();
    this.out.gain.value = this.state.volume;
    this.out.connect(ctx.destination);
    ctx.onstatechange = () => this.set({ suspended: ctx.state === 'suspended' });
    this.set({ running: true, suspended: ctx.state === 'suspended' });
    // 새로 고침 뒤 자동 시작이면 브라우저가 소리를 막아 둔다 → 화면을 누르거나 키를 누르면 풀림
    window.addEventListener('pointerdown', this.onGesture, true);
    window.addEventListener('keydown', this.onGesture, true);
    navigator.mediaDevices?.addEventListener?.('devicechange', this.onDeviceChange);
    this.hearingTimer = setInterval(() => this.updateHearing(), 150);
    if (this.state.outputId) await this.applyOutput(this.state.outputId);
    this.connect();
    await this.startMic();
  }

  stop() {
    save({ auto: false });
    window.removeEventListener('pointerdown', this.onGesture, true);
    window.removeEventListener('keydown', this.onGesture, true);
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.onDeviceChange);
    if (this.hearingTimer) clearInterval(this.hearingTimer);
    this.hearingTimer = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      ws.close();
    }
    this.stopMic();
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.out = null;
    this.sources.clear();
    this.set({
      running: false,
      connected: false,
      id: null,
      mic: 'off',
      talking: false,
      holding: false,
      latched: false,
      apiPtt: false,
      gateOpen: false,
      hearing: [],
      hearingPrivate: false,
      levelDb: -100,
      suspended: false,
    });
  }

  private resume() {
    if (this.ctx && this.ctx.state === 'suspended') void this.ctx.resume().catch(() => {});
  }

  // ── 서버 연결 ──
  private connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws/intercom`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ type: 'hello', role: 'room', device: this.device }));
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return this.onAudio(ev.data as ArrayBuffer);
      let msg: IntercomServerMessage;
      try {
        msg = JSON.parse(ev.data) as IntercomServerMessage;
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        this.set({ connected: true, id: msg.id });
        if (this.state.mic === 'on') ws.send(JSON.stringify({ type: 'mic', on: true }));
      } else if (msg.type === 'ptt') {
        this.set({ apiPtt: msg.on, apiTarget: msg.target });
        this.updateTalk();
      }
    };
    const drop = () => {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      if (this.ws !== ws) return;
      this.ws = null;
      this.set({ connected: false, id: null, apiPtt: false });
      this.updateTalk();
      if (!this.state.running) return;
      const delay = Math.min(5000, 300 * 2 ** this.retry++);
      this.reconnectTimer = setTimeout(() => this.state.running && this.connect(), delay);
    };
    ws.onclose = drop;
    ws.onerror = drop;
  }

  private sendJson(msg: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** 스트림덱 PTT 를 이 화면으로 */
  claimPtt() {
    this.sendJson({ type: 'claim-ptt' });
  }

  // ── 마이크 ──
  private async startMic() {
    const ctx = this.ctx;
    if (!ctx) return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      this.set({ mic: 'insecure', micError: null });
      return;
    }
    this.set({ mic: 'starting', micError: null });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: this.state.inputId ? { exact: this.state.inputId } : undefined,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          // 자동 음량은 끔: 조용할 때 잡음을 키워 소리 감지가 저절로 열리는 것 방지
          autoGainControl: false,
        },
      });
      if (this.ctx !== ctx) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      if (this.workletCtx !== ctx) {
        const url = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: 'text/javascript' }));
        try {
          await ctx.audioWorklet.addModule(url);
        } finally {
          URL.revokeObjectURL(url);
        }
        this.workletCtx = ctx;
      }
      const node = new AudioWorkletNode(ctx, 'ic-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
      node.port.onmessage = (ev) => this.onCapture(ev.data as Float32Array);
      const src = ctx.createMediaStreamSource(stream);
      src.connect(node);
      // 그래프 끝(스피커)까지 이어져야 처리되므로 소리 0 으로 연결
      const mute = ctx.createGain();
      mute.gain.value = 0;
      node.connect(mute).connect(ctx.destination);
      this.stream = stream;
      this.micNode = src;
      this.worklet = node;
      this.set({ mic: 'on' });
      this.sendJson({ type: 'mic', on: true });
      await this.refreshDevices();
    } catch (err) {
      const name = (err as DOMException)?.name;
      const denied = name === 'NotAllowedError' || name === 'SecurityError';
      this.set({
        mic: denied ? 'denied' : 'error',
        micError: denied
          ? '마이크 권한이 거부되었습니다 — 주소창 왼쪽 자물쇠 → 마이크 허용 후 다시 켜세요'
          : name === 'NotFoundError' || name === 'OverconstrainedError'
            ? '마이크를 찾지 못했습니다 — 연결을 확인하거나 마이크 선택을 바꾸세요'
            : `마이크를 열지 못했습니다: ${(err as Error)?.message ?? err}`,
      });
    }
  }

  private stopMic() {
    this.worklet?.port.close();
    this.worklet?.disconnect();
    this.micNode?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.worklet = null;
    this.micNode = null;
    this.stream = null;
    this.preroll.length = 0;
    if (this.state.mic === 'on') this.sendJson({ type: 'mic', on: false });
  }

  async selectInput(id: string) {
    save({ inputId: id });
    this.set({ inputId: id });
    if (!this.state.running) return;
    this.stopMic();
    await this.startMic();
  }

  async selectOutput(id: string) {
    save({ outputId: id });
    this.set({ outputId: id });
    await this.applyOutput(id);
  }

  private async applyOutput(id: string) {
    const ctx = this.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (!ctx?.setSinkId) return;
    try {
      await ctx.setSinkId(id);
    } catch {
      // 장치가 없어졌으면 기본 출력 그대로
    }
  }

  private async refreshDevices() {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const pick = (kind: MediaDeviceKind) =>
        all.filter((d) => d.kind === kind && d.deviceId !== 'communications').map((d, i) => ({ id: d.deviceId === 'default' ? '' : d.deviceId, label: d.label || `${kind === 'audioinput' ? '마이크' : '스피커'} ${i + 1}` }));
      this.set({ inputs: pick('audioinput'), outputs: pick('audiooutput') });
    } catch {
      // 목록을 못 읽어도 기본 장치로 동작
    }
  }

  // ── 말하기 ──
  /** 화면 버튼: 누르는 동안 */
  setHold(on: boolean) {
    if (this.state.holding === on) return;
    this.set({ holding: on });
    this.updateTalk();
  }

  /** 화면 버튼: 탭으로 켜고 끄기 */
  setLatched(on: boolean) {
    this.set({ latched: on, holding: false });
    this.updateTalk();
  }

  setTarget(target: number) {
    this.set({ target });
    this.updateTalk();
  }

  setGate(enabled: boolean) {
    save({ gateEnabled: enabled });
    this.set({ gateEnabled: enabled, gateOpen: false });
    this.updateTalk();
  }

  setThreshold(db: number) {
    save({ thresholdDb: db });
    this.set({ thresholdDb: db });
  }

  setVolume(v: number) {
    save({ volume: v });
    if (this.out) this.out.gain.value = v;
    this.set({ volume: v });
  }

  setInputGain(v: number) {
    save({ inputGain: v });
    this.set({ inputGain: v });
  }

  private wantTalk(): boolean {
    const s = this.state;
    return s.mic === 'on' && s.connected && (s.holding || s.latched || s.apiPtt || (s.gateEnabled && s.gateOpen));
  }

  private updateTalk() {
    const talking = this.wantTalk();
    const sendTarget = this.state.apiPtt ? this.state.apiTarget : this.state.target;
    if (talking !== this.state.talking || sendTarget !== this.state.sendTarget) this.set({ talking, sendTarget });
  }

  /** 마이크 20ms 조각 */
  private onCapture(f32: Float32Array) {
    const gain = this.state.inputGain;
    const pcm = new Int16Array(f32.length);
    let sum = 0;
    for (let i = 0; i < f32.length; i++) {
      const v = Math.max(-1, Math.min(1, f32[i] * gain));
      sum += v * v;
      pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    const db = sum > 0 ? 10 * Math.log10(sum / f32.length) : -100;
    const now = performance.now();

    // 소리 감지 (데스크 마이크 자체 스위치로 켜고 끄는 경우)
    let opened = false;
    if (this.state.gateEnabled) {
      const threshold = this.state.thresholdDb + (this.state.hearing.length > 0 ? GATE_RX_RAISE_DB : 0);
      const open = this.state.gateOpen;
      if (db >= threshold) {
        this.gateLastLoud = now;
        if (!open) {
          opened = true;
          this.set({ gateOpen: true });
        }
      } else if (open && now - this.gateLastLoud > GATE_HANGOVER_MS) {
        this.set({ gateOpen: false });
      }
    }
    this.updateTalk();

    if (this.state.talking) {
      if (opened) for (const f of this.preroll.splice(0)) this.send(f);
      this.preroll.length = 0;
      this.send(pcm);
    } else {
      this.spurtStart = true;
      this.preroll.push(pcm);
      if (this.preroll.length > GATE_PREROLL_FRAMES) this.preroll.shift();
    }

    if (now - this.lastLevelUi >= LEVEL_UI_MS) {
      this.lastLevelUi = now;
      this.set({ levelDb: Math.max(-100, Math.round(db)) });
    }
  }

  private send(pcm: Int16Array) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 32 * 1024) return;
    const payload = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const aux = (this.state.sendTarget & 0xff) | (this.spurtStart ? IC_FLAG_START : 0);
    ws.send(encodePacket({ type: IC_AUDIO, key: 0, seq: this.seq, aux }, payload));
    this.spurtStart = false;
    this.seq = (this.seq + 1) & 0xffff;
    this.state.stats.tx++;
  }

  // ── 받는 소리 ──
  private onAudio(buf: ArrayBuffer) {
    const ctx = this.ctx;
    const out = this.out;
    if (!ctx || !out) return;
    const h = decodeHeader(new Uint8Array(buf));
    if (!h || h.type !== IC_AUDIO) return;
    const bytes = buf.byteLength - IC_HEADER_BYTES;
    if (bytes <= 0 || bytes % 2 !== 0) return;
    const pcm = new Int16Array(buf.slice(IC_HEADER_BYTES));
    const stats = this.state.stats;
    stats.rx++;
    const nowMs = performance.now();
    const t = ctx.currentTime;
    let s = this.sources.get(h.key);
    if (!s || nowMs - s.lastRx > SPURT_GAP_MS || (h.aux & IC_FLAG_START) !== 0) {
      // 새로 말하기 시작: 지연 흡수만큼 뒤에 재생 시작
      s = { next: t + this.delay, expected: h.seq, lastRx: nowMs, priv: false };
      this.sources.set(h.key, s);
    } else if (h.seq !== s.expected) {
      if (!seqAfter(h.seq, s.expected)) return; // 늦게 온·중복 조각
      const gap = (h.seq - s.expected) & 0xffff;
      if (gap > 25) s.next = t + this.delay; // 크게 끊겼으면 다시 시작
      else s.next += gap * FRAME_SEC; // 잃어버린 조각 자리는 비워 둠
    }
    s.lastRx = nowMs;
    s.priv = (h.aux & IC_FLAG_PRIVATE) !== 0;
    s.expected = (h.seq + 1) & 0xffff;
    if (s.next < t + 0.005) {
      // 늦게 도착(와이파이 지연) → 지연 흡수를 늘리고 다시 맞춤
      this.delay = Math.min(DELAY_MAX, this.delay + 0.02);
      this.lastLate = nowMs;
      stats.late++;
      s.next = t + this.delay;
    } else if (s.next > t + this.delay + DELAY_EXCESS) {
      // 한꺼번에 몰려 와 너무 쌓임 → 이 조각을 버려 지연을 줄임
      stats.dropped++;
      return;
    }
    const ab = ctx.createBuffer(1, pcm.length, IC_SAMPLE_RATE);
    const ch = ab.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000;
    const node = ctx.createBufferSource();
    node.buffer = ab;
    node.connect(out);
    node.start(s.next);
    s.next += pcm.length / IC_SAMPLE_RATE;
  }

  private updateHearing() {
    const now = performance.now();
    // 10초 동안 늦은 조각이 없으면 지연 흡수를 조금씩 줄임
    if (this.delay > DELAY_MIN && now - this.lastLate > 10_000) {
      this.delay = Math.max(DELAY_MIN, this.delay - 0.01);
      this.lastLate = now;
    }
    const hearing: number[] = [];
    let priv = false;
    for (const [id, s] of this.sources) {
      if (now - s.lastRx < 300) {
        hearing.push(id);
        priv ||= s.priv;
      } else if (now - s.lastRx > 60_000) this.sources.delete(id);
    }
    hearing.sort((a, b) => a - b);
    const delayMs = Math.round(this.delay * 1000);
    const st = this.state;
    if (hearing.join() !== st.hearing.join() || priv !== st.hearingPrivate || delayMs !== st.stats.delayMs) {
      this.set({ hearing, hearingPrivate: priv, stats: { ...st.stats, delayMs } });
    }
    // 소리 감지: 조용해진 뒤 닫힘 (마이크 조각이 안 와도)
    if (st.gateOpen && now - this.gateLastLoud > GATE_HANGOVER_MS + 200) {
      this.set({ gateOpen: false });
      this.updateTalk();
    }
  }
}

let engine: WebIntercom | null = null;

/** 화면 이동(디렉터 ↔ 인터컴 화면)에도 끊기지 않도록 페이지에 하나 */
export function getIntercom(): WebIntercom {
  engine ??= new WebIntercom();
  (globalThis as { __camcueIntercom?: WebIntercom }).__camcueIntercom = engine;
  return engine;
}

export function useWebIntercom(): [IntercomEngineState, WebIntercom] {
  const e = getIntercom();
  return [useSyncExternalStore(e.subscribe, e.getState), e];
}

/** 이 브라우저 주소에서 마이크를 쓸 수 있는가 (https 또는 localhost) */
export const micAllowedHere = () => typeof window !== 'undefined' && window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
