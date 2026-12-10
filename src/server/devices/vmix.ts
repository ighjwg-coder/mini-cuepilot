// vMix TCP API (기본 포트 8099) 제어·탈리.
//
// vMix 도움말 "TCP API" (help29) 기준:
//   연결하면 "VERSION OK x.x" 한 줄을 보내 온다.
//   "FUNCTION 이름 인자" → "FUNCTION OK …" / "FUNCTION ER …"
//   "XMLTEXT XPath" → "XMLTEXT OK 값" / ER (여러 줄 값이면 "XMLTEXT 길이" 뒤에 본문)
//   "SUBSCRIBE TALLY" 후 바뀔 때마다 "TALLY OK 0121…" (입력 1번부터 한 글자씩, 0 = 꺼짐 / 1 = PGM / 2 = PVW)
//   "XML 길이" 응답은 뒤에 그 길이만큼 본문이 붙는다 (여기서는 요청하지 않지만 받으면 건너뜀)
//   "응답을 받기 전에 다음 요청을 보내지 말 것" → 요청은 하나씩 (응답 없으면 다시 연결해 응답 짝을 맞춤)
//
// 입력 번호는 vMix 화면의 입력 순서 번호다. vMix 에서 입력 순서를 바꾸면 VMIX_CAM_INPUTS 도 맞춰야 한다.
//
// 컷 라우팅 (0.1.5~): 문서에는 PreviewInput 이 "OK" 응답 전에 미리보기를 실제로 바꾸는지 나와 있지 않다
// (OBS 는 응답 뒤에 바꿔서, 미리보기 지정 직후의 컷이 그 전 미리보기를 내보냈다). 그래서 미리보기에 기대지 않는다.
//   setPreview = PreviewInput (vMix 미리보기에 올림) + 다음 컷·AUTO 로 낼 카메라 기억
//   컷   = CutDirect Input=N — 공식 함수 목록: "미리보기를 바꾸지 않고 그 입력을 바로 출력으로 컷"
//          (CutDirect 가 없는 vMix 면 아래 AUTO 와 같은 확인을 거쳐 Cut)
//   AUTO = Transition1 (vMix 1번 트랜지션 버튼, 종류·길이는 vMix 설정). 입력을 받지 않고 미리보기를 내보내므로
//          vMix 미리보기(XMLTEXT vmix/preview)가 정말 그 입력인지 확인한 뒤에만 보냄.
//          이미 출력(vmix/active) 중이면 보내지 않음. 끝내 안 바뀌면 보내지 않고 오류 (엉뚱한 화면이 나가는 것보다 안전)
//          XMLTEXT 를 못 쓰는 vMix 면 탈리(PGM/PVW 표시)로 확인
import { Socket } from 'node:net';
import type { AtemStatus, SwitcherCaps } from '../../shared/protocol';
import { camerasFrom, type AtemAdapter } from '../atem/types';

export const VMIX_DEFAULT_PORT = 8099;
/** AUTO 전에 vMix 미리보기가 지정 입력으로 바뀌었는지 확인하며 기다리는 최대 시간 */
export const VMIX_PREVIEW_CONFIRM_MS = 1000;

export interface VmixOptions {
  host: string;
  port?: number;
  /** camInputs[i] = CAM(i+1) 이 들어간 vMix 입력 번호 (0 = 없음) */
  camInputs: number[];
  retryMs?: number;
  /** 요청 하나의 응답 대기 시간. 넘으면 다시 연결 */
  timeoutMs?: number;
  /** AUTO 전 미리보기 확인 대기 (기본 VMIX_PREVIEW_CONFIRM_MS) */
  previewConfirmMs?: number;
}

/** "TALLY OK 0121" 의 숫자 부분 → PGM/PVW 입력 번호 (1부터) */
export function parseVmixTally(digits: string): { program: number[]; preview: number[] } {
  const program: number[] = [];
  const preview: number[] = [];
  [...digits].forEach((c, i) => {
    if (c === '1') program.push(i + 1);
    else if (c === '2') preview.push(i + 1);
  });
  return { program, preview };
}

interface Pending {
  head: string;
  resolve: (body: string) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** vMix 가 ER 로 답한 오류 (연결 끊김·응답 없음과 구분) */
class VmixReplyError extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const toInput = (text: string) => {
  const n = Number(text.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
};

export class VmixAdapter implements AtemAdapter {
  private socket: Socket | null = null;
  private connected = false;
  private version: string | null = null;
  private lastError: string | null = null;
  private programInputs: number[] = [];
  private previewInputs: number[] = [];
  private buf = Buffer.alloc(0);
  /** "XML 길이" / "XMLTEXT 길이" 뒤에 오는 본문을 받는 중 */
  private body: { head: string; left: number; chunks: Buffer[] } | null = null;
  private pending: Pending[] = [];
  /** 요청은 하나씩 (앞 요청의 응답을 받은 뒤 다음 요청) */
  private chain: Promise<unknown> = Promise.resolve();
  /** 다음 컷·AUTO 로 낼 카메라 (setPreview 로 지정) */
  private armed: number | null = null;
  /** XMLTEXT 를 쓸 수 있는지 (못 쓰는 vMix 면 탈리로 미리보기 확인) */
  private xmlText = true;
  /** CutDirect 를 쓸 수 있는지 (없는 vMix 면 미리보기 확인 후 Cut) */
  private cutDirect = true;
  private listeners = new Set<(s: AtemStatus) => void>();
  private retry: NodeJS.Timeout | null = null;
  private wanted = false;

  constructor(private readonly opts: VmixOptions) {}

  private get port() {
    return this.opts.port ?? VMIX_DEFAULT_PORT;
  }

  /** vMix 입력 번호 → 카메라 번호 (카메라가 아니면 null) */
  private camOf(input: number): number | null {
    const i = this.opts.camInputs.indexOf(input);
    return input > 0 && i >= 0 ? i + 1 : null;
  }

  status(): AtemStatus {
    const cams = this.programInputs.map((n) => this.camOf(n)).filter((n): n is number => n !== null);
    const pvw = this.previewInputs.map((n) => this.camOf(n)).find((n) => n !== null) ?? null;
    return {
      mode: 'vmix',
      host: `${this.opts.host}:${this.port}`,
      connected: this.connected,
      model: this.connected ? `vMix${this.version ? ` ${this.version}` : ''}` : null,
      programInput: this.connected ? (cams[0] ?? null) : null,
      previewInput: this.connected ? pvw : null,
      lastError: this.lastError,
      onAirInputs: this.connected ? [...new Set(cams)].sort((a, b) => a - b) : undefined,
    };
  }

  onStatus(listener: (s: AtemStatus) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  capabilities(): SwitcherCaps {
    return { cameras: camerasFrom(this.opts.camInputs), transition: true, macro: false, dsk: false };
  }

  connect(): Promise<void> {
    this.wanted = true;
    return this.open();
  }

  async disconnect() {
    this.wanted = false;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.socket?.destroy();
    this.socket = null;
    this.drop(new Error('연결 종료'));
    this.emit();
  }

  async setPreview(camera: number) {
    await this.request('FUNCTION', `PreviewInput Input=${this.input(camera)}`);
    this.armed = camera;
  }

  /** 지정한 카메라 입력을 바로 출력으로 (vMix 미리보기에 기대지 않음). 지정이 없으면 vMix 미리보기를 컷 */
  async cut() {
    const camera = this.armed;
    if (camera === null) {
      await this.request('FUNCTION', 'Cut');
      return;
    }
    if (this.cutDirect) {
      try {
        await this.request('FUNCTION', `CutDirect Input=${this.input(camera)}`);
        this.taken(camera);
        return;
      } catch (err) {
        if (!(err instanceof VmixReplyError)) throw err;
        this.cutDirect = false; // CutDirect 가 없는 vMix → 미리보기를 확인한 뒤 Cut
      }
    }
    await this.fromPreview(camera, 'Cut');
  }

  /** vMix 1번 트랜지션 (입력을 받지 않고 미리보기를 내보냄). 미리보기가 지정 카메라인 것을 확인한 뒤 보냄 */
  async autoTransition() {
    const camera = this.armed;
    if (camera === null) {
      await this.request('FUNCTION', 'Transition1');
      return;
    }
    await this.fromPreview(camera, 'Transition1');
  }

  async runMacro() {
    throw new Error('vMix 모드에서는 매크로를 지원하지 않습니다');
  }

  async setDownstreamKeyOnAir() {
    throw new Error('vMix 모드에서는 DSK 를 지원하지 않습니다');
  }

  private input(camera: number) {
    const n = this.opts.camInputs[camera - 1];
    if (!n) throw new Error(`CAM ${camera} 의 vMix 입력 번호가 설정되지 않았습니다 (VMIX_CAM_INPUTS)`);
    return n;
  }

  private taken(camera: number) {
    if (this.armed === camera) this.armed = null;
  }

  /**
   * 미리보기를 내보내는 함수(Cut / Transition1)를 미리보기가 지정 카메라인 것을 vMix 에게 확인한 뒤에 보냄.
   * 이미 출력 중이면 보내지 않음 (아직 안 바뀐 미리보기가 나갈 수 있으므로). 시간 안에 안 바뀌면 보내지 않고 오류
   */
  private async fromPreview(camera: number, fn: 'Cut' | 'Transition1') {
    const input = this.input(camera);
    const end = Date.now() + (this.opts.previewConfirmMs ?? VMIX_PREVIEW_CONFIRM_MS);
    for (;;) {
      const mix = await this.mixState(input);
      if (mix.onAir) break;
      if (mix.inPreview) {
        await this.request('FUNCTION', fn);
        break;
      }
      if (Date.now() >= end) {
        const what = fn === 'Cut' ? '컷' : 'AUTO 전환';
        throw new Error(`vMix 미리보기가 입력 ${input} 로 바뀌지 않아 ${what}을 보내지 않았습니다 (지금 미리보기: ${mix.preview ?? '알 수 없음'})`);
      }
      await sleep(20);
    }
    this.taken(camera);
  }

  /** vMix 의 지금 출력·미리보기. XMLTEXT 를 못 쓰면 탈리(구독)로 */
  private async mixState(input: number): Promise<{ onAir: boolean; inPreview: boolean; preview: number | null }> {
    if (this.xmlText) {
      try {
        const active = toInput(await this.request('XMLTEXT', 'vmix/active'));
        const preview = toInput(await this.request('XMLTEXT', 'vmix/preview'));
        return { onAir: active === input, inPreview: preview === input, preview };
      } catch (err) {
        if (!(err instanceof VmixReplyError)) throw err;
        this.xmlText = false;
      }
    }
    return {
      onAir: this.programInputs.includes(input),
      inPreview: this.previewInputs.includes(input),
      preview: this.previewInputs[0] ?? null,
    };
  }

  /** 요청 하나를 보내고 같은 머리말의 응답을 기다림 (앞 요청이 끝난 뒤에 보냄) */
  private request(head: string, args?: string): Promise<string> {
    const run = this.chain.then(() => this.send(head, args));
    this.chain = run.catch(() => {});
    return run;
  }

  private send(head: string, args?: string): Promise<string> {
    const socket = this.socket;
    if (!socket || !this.connected) return Promise.reject(new Error('vMix 에 연결되어 있지 않습니다'));
    const line = args ? `${head} ${args}` : head;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.pending.findIndex((p) => p.timer === timer);
        if (i >= 0) this.pending.splice(i, 1);
        reject(new Error(`vMix 응답 없음: ${line}`));
        // 늦게 온 응답이 다음 요청의 응답으로 잘못 짝지어지지 않게 연결을 새로
        if (this.socket === socket) {
          this.lastError = `vMix 응답 없음 (${line}) — 다시 연결합니다`;
          socket.destroy();
        }
      }, this.opts.timeoutMs ?? 3000);
      this.pending.push({ head, resolve, reject, timer });
      socket.write(`${line}\r\n`);
    });
  }

  /** 기다리는 요청 중 맨 앞이 이 머리말이면 응답으로 처리 (구독 탈리처럼 요청 없이 온 줄은 무시) */
  private answer(head: string, error: string | null, body: string) {
    const p = this.pending[0];
    if (!p || p.head !== head) return;
    this.pending.shift();
    clearTimeout(p.timer);
    if (error !== null) p.reject(new VmixReplyError(`vMix 오류: ${error}`));
    else p.resolve(body);
  }

  private open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new Socket();
      this.socket = socket;
      this.buf = Buffer.alloc(0);
      this.body = null;
      this.xmlText = true;
      this.cutDirect = true;
      let settled = false;
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 5000);
      socket.on('data', (d: Buffer) => this.onData(d));
      socket.once('connect', () => {
        this.connected = true;
        this.lastError = null;
        // 탈리 구독 + 지금 탈리 (요청은 하나씩)
        this.request('SUBSCRIBE', 'TALLY').catch(() => {});
        this.request('TALLY').catch(() => {});
        this.emit();
        settled = true;
        resolve();
      });
      socket.on('error', (err) => {
        this.lastError = `vMix 연결 실패 (${this.opts.host}:${this.port}): ${err.message}`;
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      socket.on('close', () => {
        if (this.socket !== socket) return;
        this.socket = null;
        const was = this.connected;
        this.connected = false;
        this.drop(new Error('vMix 연결 끊김'));
        if (was && this.wanted) this.lastError = 'vMix 연결 끊김 — 재시도 중';
        this.emit();
        this.scheduleRetry();
      });
      socket.connect(this.port, this.opts.host);
    });
  }

  private onData(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.body) {
        const n = Math.min(this.body.left, this.buf.length);
        this.body.chunks.push(this.buf.subarray(0, n));
        this.buf = this.buf.subarray(n);
        this.body.left -= n;
        if (this.body.left > 0) return;
        const { head, chunks } = this.body;
        this.body = null;
        if (head === 'XMLTEXT') this.answer(head, null, Buffer.concat(chunks).toString('utf8'));
        continue;
      }
      const end = this.buf.indexOf('\r\n');
      if (end < 0) return;
      const line = this.buf.subarray(0, end).toString('utf8');
      this.buf = this.buf.subarray(end + 2);
      this.onLine(line);
    }
  }

  private onLine(line: string) {
    const [head, status, ...rest] = line.split(' ');
    const body = rest.join(' ');
    const error = status === 'OK' ? null : body || line;
    switch (head) {
      case 'VERSION':
        this.version = body || null;
        this.emit();
        return;
      case 'TALLY':
        if (status === 'OK') {
          const t = parseVmixTally(body.trim());
          this.programInputs = t.program;
          this.previewInputs = t.preview;
          this.emit();
        }
        this.answer(head, error, body);
        return;
      case 'XML':
      case 'XMLTEXT':
        if (/^\d+$/.test(status ?? '')) {
          this.body = { head, left: Number(status), chunks: [] };
          return;
        }
        this.answer(head, error, body);
        return;
      case 'FUNCTION':
      case 'SUBSCRIBE':
        this.answer(head, error, body);
        return;
    }
  }

  private drop(err: Error) {
    for (const p of this.pending.splice(0)) {
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  private scheduleRetry() {
    if (!this.wanted || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      if (this.wanted && !this.connected) this.open().catch(() => this.emit());
    }, this.opts.retryMs ?? 3000);
  }

  private emit() {
    const s = this.status();
    for (const l of this.listeners) l(s);
  }
}
