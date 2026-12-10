// OBS Studio — obs-websocket v5 (OBS 28 이상 기본 내장, 기본 포트 4455) 제어·탈리.
//
// obs-websocket 5.x 프로토콜 기준:
//   서버 Hello(op 0) → 클라이언트 Identify(op 1, 비밀번호가 있으면 인증 문자열) → Identified(op 2)
//   요청 Request(op 6) → RequestResponse(op 7), 이벤트 Event(op 5)
//   인증 = base64(sha256( base64(sha256(비밀번호 + salt)) + challenge ))
//
// OBS 에는 "입력 번호" 가 없으므로 CAM 마다 장면(Scene) 이름을 지정한다 (OBS_CAM_SCENES).
// 탈리 = 현재 프로그램 장면 하나. 장면 안에 다른 카메라 소스가 겹쳐 있거나 트랜지션 중인 것까지는 알 수 없다.
//
// 전환 방식
//   setPreview = 다음에 낼 카메라를 기억(armed) + 스튜디오 모드면 OBS 미리보기에도 올림
//   컷  = 기억한 카메라 장면을 프로그램으로 "즉시" (OBS 트랜지션을 잠깐 '자르기'로 바꿨다가 원래대로)
//   AUTO = 기억한 카메라 장면을 프로그램으로, OBS 에서 고른 트랜지션 그대로 (예: 서서히 사라지기 300ms)
//
// 주의 (OBS 소스 frontend/OBSStudioAPI.cpp 기준):
//   미리보기 변경·트랜지션 변경·스튜디오 모드 전환 버튼은 OBS 화면 스레드에 "줄만 세우고" 바로 응답,
//   프로그램 장면 변경(SetCurrentProgramScene)만 처리가 끝난 뒤 응답한다 (같은 줄에서 차례로 처리).
//   그래서 미리보기 이벤트·상태를 기다리지 말고 기억한 카메라 장면을 직접 지정해야 한다
//   (예전 방식은 바로 이어지는 컷·AUTO 가 바뀌기 전의 미리보기 장면을 내보냈음).
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import type { AtemStatus, SwitcherCaps } from '../../shared/protocol';
import { camerasFrom, type AtemAdapter } from '../atem/types';

export const OBS_DEFAULT_PORT = 4455;

/** EventSubscription: General(1) | Scenes(4) | Ui(1024, 스튜디오 모드 전환) */
const EVENT_SUBS = 1 | 4 | 1024;

/** 컷 뒤 OBS 화면이 실제로 바뀔 때까지(영상 1~2프레임) 기다렸다가 원래 트랜지션으로 되돌림 */
export const OBS_CUT_SETTLE_MS = 100;

interface BatchRequest {
  requestType: string;
  requestData?: Record<string, unknown>;
}

interface BatchResult {
  requestType: string;
  requestStatus?: { result?: boolean; code?: number; comment?: string };
  responseData?: Record<string, any>;
}

export interface ObsOptions {
  host: string;
  port?: number;
  password?: string;
  /** camScenes[i] = CAM(i+1) 장면 이름 ('' = 없음) */
  camScenes: string[];
  retryMs?: number;
  timeoutMs?: number;
}

export function obsAuth(password: string, salt: string, challenge: string): string {
  const sha = (s: string) => createHash('sha256').update(s).digest('base64');
  return sha(sha(password + salt) + challenge);
}

interface ObsMessage {
  op: number;
  d: Record<string, any>;
}

export class ObsAdapter implements AtemAdapter {
  private ws: WebSocket | null = null;
  private identified = false;
  private version: string | null = null;
  private lastError: string | null = null;
  private programScene: string | null = null;
  private previewScene: string | null = null;
  private studioMode = false;
  /** 다음 컷·AUTO 로 낼 카메라 (setPreview 로 지정). OBS 미리보기 이벤트를 기다리지 않음 */
  private armed: number | null = null;
  /** 전환 명령은 하나씩 (시험 컷과 큐 진행이 겹쳐도 섞이지 않게) */
  private chain: Promise<void> = Promise.resolve();
  /** 직전 컷에서 되돌린 트랜지션 (OBS 가 되돌리기를 아직 처리 못 했을 때 '자르기'로 읽히는 것 보정) */
  private restored: { name: string; until: number } | null = null;
  private seq = 0;
  private pending = new Map<string, { resolve: (data: Record<string, any>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private listeners = new Set<(s: AtemStatus) => void>();
  private retry: NodeJS.Timeout | null = null;
  private wanted = false;

  constructor(private readonly opts: ObsOptions) {}

  private get port() {
    return this.opts.port ?? OBS_DEFAULT_PORT;
  }

  private camOf(scene: string | null): number | null {
    if (!scene) return null;
    const i = this.opts.camScenes.indexOf(scene);
    return i >= 0 ? i + 1 : null;
  }

  status(): AtemStatus {
    const on = this.identified;
    const pgm = this.camOf(this.programScene);
    return {
      mode: 'obs',
      host: `${this.opts.host}:${this.port}`,
      connected: on,
      model: on ? `OBS${this.version ? ` ${this.version}` : ''}${this.studioMode ? ' · 스튜디오 모드' : ''}${this.programScene ? ` · ${this.programScene}` : ''}` : null,
      programInput: on ? pgm : null,
      previewInput: on ? (this.studioMode ? this.camOf(this.previewScene) : this.armed) : null,
      lastError: this.lastError,
      onAirInputs: on ? (pgm === null ? [] : [pgm]) : undefined,
    };
  }

  onStatus(listener: (s: AtemStatus) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  capabilities(): SwitcherCaps {
    return { cameras: camerasFrom(this.opts.camScenes.map((s) => (s ? 1 : 0))), transition: true, macro: false, dsk: false };
  }

  connect(): Promise<void> {
    this.wanted = true;
    return this.open();
  }

  async disconnect() {
    this.wanted = false;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const ws = this.ws;
    this.ws = null;
    this.identified = false;
    ws?.terminate();
    this.drop(new Error('연결 종료'));
    this.emit();
  }

  setPreview(camera: number) {
    return this.serial(async () => {
      const scene = this.scene(camera);
      if (this.studioMode) await this.request('SetCurrentPreviewScene', { sceneName: scene });
      this.armed = camera;
      this.emit();
    });
  }

  /** 즉시 전환 (OBS 에서 고른 트랜지션과 무관) */
  cut() {
    return this.serial(async () => {
      const camera = this.target();
      await this.cutTo(this.scene(camera));
      this.taken(camera);
    });
  }

  /** OBS 에서 고른 트랜지션으로 전환. 스튜디오 모드여도 장면을 직접 지정 → 미리보기 상태와 무관하게 정확 */
  autoTransition() {
    return this.serial(async () => {
      const camera = this.target();
      await this.request('SetCurrentProgramScene', { sceneName: this.scene(camera) });
      this.taken(camera);
    });
  }

  async runMacro() {
    throw new Error('OBS 모드에서는 매크로를 지원하지 않습니다');
  }

  async setDownstreamKeyOnAir() {
    throw new Error('OBS 모드에서는 DSK 를 지원하지 않습니다');
  }

  private scene(camera: number) {
    const s = this.opts.camScenes[camera - 1];
    if (!s) throw new Error(`CAM ${camera} 의 OBS 장면 이름이 설정되지 않았습니다 (OBS_CAM_SCENES)`);
    return s;
  }

  /** 컷·AUTO 대상: setPreview 로 지정한 카메라, 없으면 (스튜디오 모드) OBS 미리보기 장면 */
  private target(): number {
    const camera = this.armed ?? (this.studioMode ? this.camOf(this.previewScene) : null);
    if (camera === null) throw new Error('전환할 카메라 장면이 지정되지 않음');
    return camera;
  }

  private taken(camera: number) {
    if (this.armed === camera) this.armed = null;
    this.emit();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * 즉시 전환. 현재 트랜지션이 '자르기'가 아니면 한 묶음(batch)으로
   * [자르기로 바꿈 → 장면 전환 → 화면이 바뀔 때까지 잠깐 대기 → 원래 트랜지션으로] 을 OBS 안에서 차례로 실행.
   * (OBS 는 같은 순서로 처리하므로 중간에 다른 트랜지션이 끼지 않음. 사용자가 고른 트랜지션·시간은 그대로 남음)
   */
  private async cutTo(sceneName: string) {
    const list = await this.request('GetSceneTransitionList').catch(() => null);
    let current: string | null = list?.currentSceneTransitionName ?? null;
    let currentKind: string | null = list?.currentSceneTransitionKind ?? null;
    if (currentKind === 'cut_transition' && this.restored && Date.now() < this.restored.until) {
      // 바로 앞 컷의 "원래대로" 가 OBS 줄에 아직 남아 있음 → 사용자가 고른 트랜지션은 그것
      current = this.restored.name;
      currentKind = null;
    }
    const transitions: Array<{ transitionName?: string; transitionKind?: string }> = Array.isArray(list?.transitions) ? list.transitions : [];
    const cutName = transitions.find((t) => t.transitionKind === 'cut_transition')?.transitionName ?? null;
    if (!current || !cutName || currentKind === 'cut_transition' || current === cutName) {
      // 이미 자르기이거나 트랜지션 정보를 못 읽음 → 장면만 바꿈
      await this.request('SetCurrentProgramScene', { sceneName });
      return;
    }
    const results = await this.requestBatch(
      [
        { requestType: 'SetCurrentSceneTransition', requestData: { transitionName: cutName } },
        { requestType: 'SetCurrentProgramScene', requestData: { sceneName } },
        { requestType: 'Sleep', requestData: { sleepMillis: OBS_CUT_SETTLE_MS } },
        { requestType: 'SetCurrentSceneTransition', requestData: { transitionName: current } },
      ],
      OBS_CUT_SETTLE_MS,
    );
    const failed = (i: number) => (results[i]?.requestStatus?.result === true ? null : results[i]);
    if (!failed(3)) this.restored = { name: current, until: Date.now() + 1000 };
    const program = failed(1);
    if (program) throw new Error(`OBS 오류 (SetCurrentProgramScene): ${program.requestStatus?.comment ?? program.requestStatus?.code ?? '응답 없음'}`);
    if (failed(3)) throw new Error(`컷은 됐지만 OBS 트랜지션을 '${current}'(으)로 되돌리지 못했습니다 — OBS 에서 직접 바꿔 주세요`);
  }

  private request(requestType: string, requestData?: Record<string, unknown>): Promise<Record<string, any>> {
    const ws = this.ws;
    if (!ws || !this.identified) return Promise.reject(new Error('OBS 에 연결되어 있지 않습니다'));
    const requestId = String(++this.seq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`OBS 응답 없음: ${requestType}`));
      }, this.opts.timeoutMs ?? 3000);
      this.pending.set(requestId, { resolve, reject, timer });
      ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, ...(requestData ? { requestData } : {}) } }));
    });
  }

  /** 여러 요청을 OBS 안에서 차례로 실행 (op 8 RequestBatch, SerialRealtime) */
  private requestBatch(requests: BatchRequest[], extraMs = 0): Promise<BatchResult[]> {
    const ws = this.ws;
    if (!ws || !this.identified) return Promise.reject(new Error('OBS 에 연결되어 있지 않습니다'));
    const requestId = String(++this.seq);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`OBS 응답 없음: ${requests.map((r) => r.requestType).join(', ')}`));
      }, (this.opts.timeoutMs ?? 3000) + extraMs);
      this.pending.set(requestId, { resolve: (d) => resolve(Array.isArray(d.results) ? d.results : []), reject, timer });
      ws.send(JSON.stringify({ op: 8, d: { requestId, haltOnFailure: false, executionType: 0, requests } }));
    });
  }

  private open(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      const ws = new WebSocket(`ws://${this.opts.host}:${this.port}`, { handshakeTimeout: 5000 });
      this.ws = ws;
      ws.on('message', (raw) => {
        let msg: ObsMessage;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        this.onMessage(ws, msg, done);
      });
      ws.on('error', (err) => {
        this.lastError = `OBS 연결 실패 (${this.opts.host}:${this.port}): ${err.message}`;
        done(err);
      });
      ws.on('close', (code, reason) => {
        if (this.ws !== ws) return;
        this.ws = null;
        const was = this.identified;
        this.identified = false;
        this.drop(new Error('OBS 연결 끊김'));
        // 4009 = 인증 실패 (비밀번호 틀림)
        if (code === 4009) this.lastError = 'OBS 비밀번호가 맞지 않습니다 (OBS → 도구 → WebSocket 서버 설정)';
        else if (was) this.lastError = 'OBS 연결 끊김 — 재시도 중';
        else if (!this.lastError) this.lastError = `OBS 연결 실패 (${code}${reason.length ? ` ${reason.toString()}` : ''})`;
        done(new Error(this.lastError));
        this.emit();
        this.scheduleRetry();
      });
    });
  }

  private onMessage(ws: WebSocket, msg: ObsMessage, done: (err?: Error) => void) {
    const d = msg.d ?? {};
    switch (msg.op) {
      case 0: {
        // Hello
        this.version = typeof d.obsWebSocketVersion === 'string' ? d.obsWebSocketVersion : null;
        const identify: Record<string, unknown> = { rpcVersion: 1, eventSubscriptions: EVENT_SUBS };
        if (d.authentication) {
          if (!this.opts.password) {
            this.lastError = 'OBS 에 비밀번호가 걸려 있습니다 — OBS_PASSWORD 를 입력해 주세요';
            done(new Error(this.lastError));
            ws.close();
            return;
          }
          identify.authentication = obsAuth(this.opts.password, d.authentication.salt, d.authentication.challenge);
        }
        ws.send(JSON.stringify({ op: 1, d: identify }));
        return;
      }
      case 2:
        // Identified
        this.identified = true;
        this.lastError = null;
        this.refresh()
          .then(() => done())
          .catch((err) => {
            this.lastError = `OBS 상태 읽기 실패: ${(err as Error).message}`;
            done();
          })
          .finally(() => this.emit());
        return;
      case 5: {
        const e = d.eventData ?? {};
        switch (d.eventType) {
          case 'CurrentProgramSceneChanged':
            this.programScene = e.sceneName ?? null;
            // (스튜디오 모드 꺼짐) 운영자가 OBS 에서 직접 그 장면을 냈으면 "다음 카메라" 표시는 지움
            if (!this.studioMode && this.armed !== null && this.camOf(this.programScene) === this.armed) this.armed = null;
            break;
          case 'CurrentPreviewSceneChanged':
            this.previewScene = e.sceneName ?? null;
            break;
          case 'StudioModeStateChanged':
            this.studioMode = !!e.studioModeEnabled;
            if (this.studioMode) this.refreshPreview().finally(() => this.emit());
            else this.previewScene = null;
            break;
          default:
            return;
        }
        this.emit();
        return;
      }
      case 7: {
        const p = this.pending.get(d.requestId);
        if (!p) return;
        this.pending.delete(d.requestId);
        clearTimeout(p.timer);
        if (d.requestStatus?.result) p.resolve(d.responseData ?? {});
        else p.reject(new Error(`OBS 오류 (${d.requestType}): ${d.requestStatus?.comment ?? d.requestStatus?.code ?? '알 수 없음'}`));
        return;
      }
      case 9: {
        // RequestBatchResponse
        const p = this.pending.get(d.requestId);
        if (!p) return;
        this.pending.delete(d.requestId);
        clearTimeout(p.timer);
        p.resolve(d);
        return;
      }
    }
  }

  private async refresh() {
    const pgm = await this.request('GetCurrentProgramScene');
    this.programScene = pgm.currentProgramSceneName ?? pgm.sceneName ?? null;
    const sm = await this.request('GetStudioModeEnabled');
    this.studioMode = !!sm.studioModeEnabled;
    await this.refreshPreview();
  }

  private async refreshPreview() {
    if (!this.studioMode) {
      this.previewScene = null;
      return;
    }
    const pvw = await this.request('GetCurrentPreviewScene').catch(() => ({}) as Record<string, any>);
    this.previewScene = pvw.currentPreviewSceneName ?? pvw.sceneName ?? null;
  }

  private drop(err: Error) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private scheduleRetry() {
    if (!this.wanted || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      if (this.wanted && !this.identified) this.open().catch(() => this.emit());
    }, this.opts.retryMs ?? 3000);
  }

  private emit() {
    const s = this.status();
    for (const l of this.listeners) l(s);
  }
}
