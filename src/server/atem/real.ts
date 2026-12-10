// 실제 ATEM 스위처 어댑터 (atem-connection).
// atem-connection 은 connect() 이후 연결이 끊기면 스스로 재접속을 시도한다.
// 연결 실패/끊김은 예외로 앱을 멈추지 않고 status() 로만 노출한다.
//
// 컷 라우팅 (0.1.5~ 검수):
//   - PVW 지정 → CUT/AUTO 순서는 보장됨: 명령마다 ATEM 의 수신 확인(ack)을 받은 뒤 다음 명령을 보낸다 (atem-connection 소스 확인)
//   - 장비에 없는 입력·M/E 는 보내기 전에 오류. ATEM 이 그 PVW 명령을 무시하면 그 전 PVW 화면이 컷되어 나가기 때문
//   - AUTO 전환이 진행 중이면 끝난 뒤에 PVW 를 바꿈 (전환 중 PVW 변경 시 ATEM 동작은 문서로 확인되지 않음).
//     T바를 중간에 세워 둔 경우처럼 전환이 멈춰 있으면 기다리지 않음
//   - 컷 뒤 PGM 이 지정 입력으로 바뀌었는지(AUTO 는 전환이 시작됐는지) ATEM 상태로 확인. 아니면 실패로 기록
//     (atem-connection 은 명령이 전달되지 않아도 오류를 내지 않으므로)
import type { Atem } from 'atem-connection';
import type { TallyBySourceProps } from 'atem-connection/dist/commands/TallyBySourceCommand';
import type { AtemStatus } from '../../shared/protocol';
import type { AtemAdapter } from './types';

/** ATEM 소스별 탈리(TlSr)에서 PGM 에 나가는 입력 번호 (디졸브 중이면 두 입력 모두) */
export function programSources(props: TallyBySourceProps): number[] {
  return Object.entries(props)
    .filter(([, t]) => t?.program)
    .map(([src]) => Number(src))
    .sort((a, b) => a - b);
}

/** 이 어댑터가 쓰는 atem-connection Atem 의 부분 (시험용 가짜로 바꿔 끼울 수 있게) */
export type AtemLike = Pick<
  Atem,
  'on' | 'connect' | 'destroy' | 'state' | 'changePreviewInput' | 'cut' | 'autoTransition' | 'macroRun' | 'setDownstreamKeyOnAir'
>;

/** 컷 결과·AUTO 시작을 ATEM 상태로 확인하며 기다리는 최대 시간 */
export const ATEM_CONFIRM_MS = 1000;
/** 진행 중인 AUTO 전환이 끝나기를 기다리는 최대 시간 */
export const ATEM_TRANSITION_WAIT_MS = 4000;
/** 전환 위치가 이만큼 그대로면 멈춘 것(T바를 중간에 둠)으로 보고 기다리지 않음 */
const TRANSITION_STALL_MS = 250;

export interface RealAtemOptions {
  host: string;
  port?: number;
  /** 제어할 M/E 버스 (0부터). 기본 M/E 1 */
  mixEffect?: number;
  /** 시험용: atem-connection 대신 쓸 객체 */
  createAtem?: () => AtemLike;
  confirmMs?: number;
  transitionWaitMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class RealAtemAdapter implements AtemAdapter {
  private atem: AtemLike | null = null;
  private connected = false;
  private lastError: string | null = null;
  private listeners = new Set<(s: AtemStatus) => void>();
  private readonly me: number;
  /** 스위처가 보내 준 소스별 탈리 (아직 못 받았으면 null) */
  private onAir: number[] | null = null;
  /** setPreview 로 지정한 입력 (다음 CUT/AUTO 로 나갈 것) */
  private armed: number | null = null;

  constructor(private readonly opts: RealAtemOptions) {
    this.me = opts.mixEffect ?? 0;
  }

  status(): AtemStatus {
    const me = this.connected ? this.atem?.state?.video.mixEffects[this.me] : undefined;
    return {
      mode: 'real',
      host: this.opts.port ? `${this.opts.host}:${this.opts.port}` : this.opts.host,
      connected: this.connected,
      model: (this.connected && this.atem?.state?.info.productIdentifier) || null,
      programInput: me?.programInput ?? null,
      previewInput: me?.previewInput ?? null,
      lastError: this.lastError,
      ...(this.connected && this.onAir ? { onAirInputs: this.onAir } : {}),
    };
  }

  onStatus(listener: (s: AtemStatus) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async connect() {
    if (this.atem) return;
    // 라이브러리는 필요할 때만 로드 (mock/disabled 모드에서는 워커 스레드를 띄우지 않음)
    const { Atem, Commands } = await import('atem-connection');
    const atem: AtemLike = this.opts.createAtem ? this.opts.createAtem() : new Atem();
    this.atem = atem;

    atem.on('connected', () => {
      this.connected = true;
      this.lastError = null;
      this.emit();
    });
    atem.on('disconnected', () => {
      this.connected = false;
      this.onAir = null;
      this.lastError = '연결 끊김 — 자동 재접속 시도 중';
      this.emit();
    });
    atem.on('error', (msg) => {
      this.lastError = String(msg);
      this.emit();
    });
    // 소스별 탈리: 디졸브·키·PIP 로 여러 입력이 동시에 나가는 것까지 스위처 기준으로 받는다
    atem.on('receivedCommands', (cmds) => {
      const tally = cmds.find((c): c is InstanceType<typeof Commands.TallyBySourceCommand> => c instanceof Commands.TallyBySourceCommand);
      if (!tally) return;
      this.onAir = programSources(tally.properties);
      this.emit();
    });
    atem.on('stateChanged', (_state, paths) => {
      if (paths.some((p) => p.startsWith('video.mixEffects') || p.startsWith('info'))) this.emit();
    });

    try {
      await atem.connect(this.opts.host, this.opts.port);
    } catch (err) {
      this.lastError = `연결 실패: ${(err as Error).message}`;
      this.emit();
      throw err;
    }
  }

  async disconnect() {
    const atem = this.atem;
    this.atem = null;
    this.connected = false;
    this.onAir = null;
    this.emit();
    if (atem) await atem.destroy().catch(() => {});
  }

  async setPreview(input: number) {
    const atem = this.ready();
    this.checkInput(atem, input);
    await this.afterTransition();
    await this.ready().changePreviewInput(input, this.me);
    this.armed = input;
  }

  async cut() {
    const atem = this.ready();
    const target = this.target(atem);
    await atem.cut(this.me);
    if (target === null) return;
    await this.confirm(() => this.mixEffect()?.programInput === target, `ATEM 이 컷을 반영하지 않았습니다 (PGM 이 입력 ${target} 로 바뀌지 않음)`);
  }

  async autoTransition() {
    const atem = this.ready();
    const target = this.target(atem);
    await atem.autoTransition(this.me);
    if (target === null) return;
    await this.confirm(() => {
      const me = this.mixEffect();
      return !!me && (me.transitionPosition.inTransition || me.programInput === target);
    }, `ATEM 이 AUTO 전환을 시작하지 않았습니다 (입력 ${target})`);
  }

  async runMacro(index: number) {
    await this.ready().macroRun(index);
  }

  async setDownstreamKeyOnAir(keyer: number, onAir: boolean) {
    await this.ready().setDownstreamKeyOnAir(onAir, keyer);
  }

  private ready(): AtemLike {
    if (!this.atem || !this.connected) throw new Error('ATEM 미연결');
    if (!this.atem.state?.video.mixEffects[this.me]) {
      throw new Error(`이 ATEM 에는 M/E ${this.me + 1} 이 없습니다 — 장비 연결의 M/E 설정(ATEM_ME)을 확인하세요`);
    }
    return this.atem;
  }

  private mixEffect() {
    return this.connected ? this.atem?.state?.video.mixEffects[this.me] : undefined;
  }

  /** 이번 CUT/AUTO 로 PGM 에 나갈 입력: setPreview 로 지정한 것, 없으면 지금 PVW */
  private target(atem: AtemLike): number | null {
    const t = this.armed ?? atem.state?.video.mixEffects[this.me]?.previewInput ?? null;
    this.armed = null;
    return t;
  }

  /** 입력 목록을 받았으면 그 안에 있는지 (CAM n = ATEM 입력 n) */
  private checkInput(atem: AtemLike, input: number) {
    const inputs = atem.state?.inputs;
    if (!inputs || Object.keys(inputs).length === 0) return;
    if (!inputs[input]) {
      const model = atem.state?.info.productIdentifier ?? 'ATEM';
      throw new Error(`이 스위처(${model})에는 입력 ${input} 이 없습니다 — CAM ${input} 은 ATEM 입력 ${input} 번으로 나갑니다`);
    }
  }

  /** 진행 중인 AUTO 전환이 끝날 때까지 기다림 (멈춰 있거나 최대 시간이 지나면 그냥 진행) */
  private async afterTransition() {
    let tp = this.mixEffect()?.transitionPosition;
    if (!tp?.inTransition) return;
    const end = Date.now() + (this.opts.transitionWaitMs ?? ATEM_TRANSITION_WAIT_MS);
    let last = `${tp.handlePosition}/${tp.remainingFrames}`;
    let movedAt = Date.now();
    while (Date.now() < end) {
      await sleep(10);
      tp = this.mixEffect()?.transitionPosition;
      if (!tp?.inTransition) return;
      const now = `${tp.handlePosition}/${tp.remainingFrames}`;
      if (now !== last) {
        last = now;
        movedAt = Date.now();
      } else if (Date.now() - movedAt >= TRANSITION_STALL_MS) return;
    }
  }

  /** ATEM 상태가 ok() 가 될 때까지 (명령 뒤 상태 보고는 보통 1~2 프레임 안에 옴) */
  private async confirm(ok: () => boolean, message: string) {
    const end = Date.now() + (this.opts.confirmMs ?? ATEM_CONFIRM_MS);
    while (!ok()) {
      if (!this.connected) throw new Error('ATEM 연결 끊김 — 명령이 전달됐는지 확인하지 못했습니다');
      if (Date.now() >= end) throw new Error(message);
      await sleep(5);
    }
  }

  private emit() {
    const s = this.status();
    for (const l of this.listeners) l(s);
  }
}
