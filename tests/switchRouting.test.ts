// 스위처 컷 라우팅 검수 (0.1.5): ATEM 어댑터(가짜 ATEM) · Mock ATEM · 시험 컷과 큐 진행이 겹칠 때
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockAtemAdapter, RealAtemAdapter, executeAtemAction, type AtemLike, type RealAtemOptions } from '../src/server/atem';
import { DeviceManager } from '../src/server/devices/manager';
import { ShowRuntime } from '../src/server/runtime';
import { ManualTimecodeSource } from '../src/server/timecode';
import { sampleService } from './fixtures';

const until = async (fn: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('시간 초과');
    await new Promise((r) => setTimeout(r, 5));
  }
};

interface FakeAtemOptions {
  /** 있는 입력 (기본 1~8 + 컬러바 1000) */
  inputs?: number[];
  mixEffects?: number;
  /** 한 프레임 (ms) */
  frameMs?: number;
  /** AUTO 길이 (프레임) */
  rateFrames?: number;
  /** 전환 중 PVW 명령을 무시 — 실제 ATEM 동작은 문서로 확인되지 않아 최악의 경우를 흉내 */
  ignorePreviewInTransition?: boolean;
  /** 수신 확인(ack)만 하고 반영하지 않음 (명령 유실 흉내) */
  dropCommands?: boolean;
}

interface Me {
  programInput: number;
  previewInput: number;
  transitionPosition: { inTransition: boolean; handlePosition: number; remainingFrames: number };
}

/**
 * 가짜 ATEM (atem-connection 의 Atem 자리에 끼움).
 * 실제 ATEM 처럼 명령은 받은 순서대로 처리하고, 수신 확인(ack)은 바로, 상태 반영은 한 프레임 뒤.
 * 없는 입력으로의 PVW 명령은 무시 (그 경우 실제 ATEM 동작도 확인되지 않음 → 무시를 가정).
 */
class FakeAtem extends EventEmitter {
  readonly state: {
    info: { productIdentifier: string };
    inputs: Record<number, { inputId: number }>;
    video: { mixEffects: Me[] };
  };
  readonly received: Array<{ cmd: string; input?: number; inTransition: boolean }> = [];
  private auto: NodeJS.Timeout | null = null;

  constructor(private readonly o: FakeAtemOptions = {}) {
    super();
    this.state = {
      info: { productIdentifier: 'ATEM 시험용' },
      inputs: Object.fromEntries((o.inputs ?? [1, 2, 3, 4, 5, 6, 7, 8, 1000]).map((n) => [n, { inputId: n }])),
      video: {
        mixEffects: Array.from({ length: o.mixEffects ?? 1 }, () => ({
          programInput: 1,
          previewInput: 2,
          transitionPosition: { inTransition: false, handlePosition: 0, remainingFrames: 0 },
        })),
      },
    };
  }

  get me0() {
    return this.state.video.mixEffects[0];
  }

  async connect() {
    setTimeout(() => this.emit('connected'), 1);
  }
  async destroy() {
    this.stop(this.me0);
  }

  changePreviewInput(input: number, me = 0) {
    return this.command('PrvI', me, input, (m) => {
      if (!this.state.inputs[input]) return;
      if (m.transitionPosition.inTransition && this.o.ignorePreviewInTransition) return;
      m.previewInput = input;
    });
  }
  cut(me = 0) {
    return this.command('DCut', me, undefined, (m) => {
      this.stop(m);
      [m.programInput, m.previewInput] = [m.previewInput, m.programInput];
    });
  }
  autoTransition(me = 0) {
    return this.command('DAut', me, undefined, (m) => {
      const total = this.o.rateFrames ?? 10;
      m.transitionPosition = { inTransition: true, handlePosition: 0, remainingFrames: total };
      this.auto = setInterval(() => {
        const left = m.transitionPosition.remainingFrames - 1;
        if (left <= 0) {
          this.stop(m);
          [m.programInput, m.previewInput] = [m.previewInput, m.programInput];
        } else m.transitionPosition = { inTransition: true, handlePosition: Math.round((1 - left / total) * 10000), remainingFrames: left };
        this.emit('stateChanged', this.state, [`video.mixEffects.${me}.transitionPosition`]);
      }, this.o.frameMs ?? 10);
    });
  }
  async macroRun() {}
  async setDownstreamKeyOnAir() {}

  private stop(m: Me) {
    if (this.auto) clearInterval(this.auto);
    this.auto = null;
    m.transitionPosition = { inTransition: false, handlePosition: 0, remainingFrames: 0 };
  }

  private command(cmd: string, me: number, input: number | undefined, apply: (m: Me) => void) {
    const m = this.state.video.mixEffects[me];
    this.received.push({ cmd, ...(input !== undefined ? { input } : {}), inTransition: !!m?.transitionPosition.inTransition });
    setTimeout(() => {
      if (!m || this.o.dropCommands) return;
      apply(m);
      this.emit('stateChanged', this.state, [`video.mixEffects.${me}`]);
    }, this.o.frameMs ?? 10);
    return new Promise<void>((r) => setTimeout(r, 2));
  }
}

const adapters: RealAtemAdapter[] = [];
afterEach(async () => {
  for (const a of adapters.splice(0)) await a.disconnect();
});

async function realWithFake(o: FakeAtemOptions = {}, opts: Partial<RealAtemOptions> = {}) {
  const fake = new FakeAtem(o);
  const atem = new RealAtemAdapter({ host: '시험', createAtem: () => fake as unknown as AtemLike, ...opts });
  adapters.push(atem);
  await atem.connect();
  await until(() => atem.status().connected);
  return { fake, atem };
}

describe('ATEM 어댑터 — 컷 라우팅 (가짜 ATEM)', () => {
  it('PVW 지정 → CUT: 지정 입력이 PGM 으로, ATEM 상태로 확인한 뒤 끝남', async () => {
    const { fake, atem } = await realWithFake();
    await executeAtemAction(atem, 3, { kind: 'cut' });
    expect(fake.me0.programInput).toBe(3);
    expect(fake.received.map((r) => r.cmd)).toEqual(['PrvI', 'DCut']);
    expect(atem.status()).toMatchObject({ programInput: 3, previewInput: 1 });

    for (const cam of [5, 2, 8]) {
      await executeAtemAction(atem, cam, { kind: 'cut' });
      expect(fake.me0.programInput).toBe(cam);
    }
  });

  it('장비에 없는 입력(4입력 모델의 CAM 5)은 보내기 전에 오류 — 그 전 PVW 화면이 컷되어 나가지 않음', async () => {
    const { fake, atem } = await realWithFake({ inputs: [1, 2, 3, 4, 1000] });
    await expect(executeAtemAction(atem, 5, { kind: 'cut' })).rejects.toThrow('입력 5 이 없습니다');
    await expect(atem.setPreview(6)).rejects.toThrow('입력 6 이 없습니다');
    expect(fake.received).toEqual([]);
    expect(fake.me0.programInput).toBe(1);
  });

  it('없는 M/E (M/E 하나인 모델에 ATEM_ME=2) → 보내기 전에 오류', async () => {
    const { fake, atem } = await realWithFake({}, { mixEffect: 1 });
    await expect(executeAtemAction(atem, 3, { kind: 'cut' })).rejects.toThrow('M/E 2');
    expect(fake.received).toEqual([]);
  });

  it('AUTO 전환 중에 컷 GO → 전환이 끝난 뒤 PVW·CUT (ATEM 이 전환 중 PVW 를 무시해도 지정 카메라가 나감)', async () => {
    const { fake, atem } = await realWithFake({ ignorePreviewInTransition: true, rateFrames: 40 });
    await executeAtemAction(atem, 4, { kind: 'auto' }); // 40프레임 × 10ms
    expect(fake.me0.transitionPosition.inTransition).toBe(true);
    await executeAtemAction(atem, 3, { kind: 'cut' });
    expect(fake.me0.programInput).toBe(3);
    expect(fake.received.filter((r) => r.cmd === 'PrvI' && r.inTransition)).toEqual([]);
  });

  it('AUTO 는 전환이 시작되면 끝 (전환이 끝나기를 기다리지 않음)', async () => {
    const { fake, atem } = await realWithFake({ rateFrames: 100 });
    await executeAtemAction(atem, 3, { kind: 'auto' });
    expect(fake.me0.transitionPosition.inTransition).toBe(true);
    await until(() => fake.me0.programInput === 3);
  });

  it('T바를 중간에 세워 둔(멈춘) 전환은 기다리지 않고, 컷이 반영되지 않으면 실패로 알림', async () => {
    const { fake, atem } = await realWithFake({ ignorePreviewInTransition: true }, { confirmMs: 200 });
    fake.me0.transitionPosition = { inTransition: true, handlePosition: 5000, remainingFrames: 12 };
    const t0 = Date.now();
    await expect(executeAtemAction(atem, 3, { kind: 'cut' })).rejects.toThrow('반영하지 않았습니다');
    expect(Date.now() - t0).toBeLessThan(1500); // 최대 대기(4초)까지 가지 않음
  });

  it('명령이 반영되지 않으면 실패로 알림 (atem-connection 은 명령이 안 가도 오류를 내지 않음)', async () => {
    const { atem } = await realWithFake({ dropCommands: true }, { confirmMs: 100 });
    await expect(executeAtemAction(atem, 3, { kind: 'cut' })).rejects.toThrow('반영하지 않았습니다');
  });
});

describe('Mock ATEM (가상 스위처)', () => {
  it('AUTO 중 컷 → 컷한 카메라가 그대로 (AUTO 가 끝날 때 다시 바뀌지 않음)', async () => {
    vi.useFakeTimers();
    try {
      const atem = new MockAtemAdapter({ transitionMs: 1000 });
      await atem.connect();
      await executeAtemAction(atem, 3, { kind: 'auto' });
      vi.advanceTimersByTime(400);
      await executeAtemAction(atem, 4, { kind: 'cut' });
      expect(atem.status().programInput).toBe(4);
      vi.advanceTimersByTime(1000);
      expect(atem.status().programInput).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('시험 컷 + 큐 진행이 겹칠 때', () => {
  it('PVW 지정과 컷 사이에 다른 명령이 끼지 않음 (각자 지정한 카메라가 나감)', async () => {
    const m = new DeviceManager({ env: { ATEM_HOST: 'mock' }, configPath: null });
    const runtime = new ShowRuntime({ atem: m.switcher, timecode: new ManualTimecodeSource(), log: () => {} });
    runtime.load(sampleService());
    await m.start();
    await until(() => m.switcher.status().connected);
    const mock = m.switcher.current as MockAtemAdapter;

    // GO (CAM 1 컷 + 다음 큐 PVW 준비) 와 시험 컷 CAM 4 를 동시에
    runtime.command({ command: 'GO' });
    const take = m.testTake(4);
    await Promise.all([take, runtime.idle()]);

    const log = mock.log;
    log.forEach((e, i) => {
      if (e.op === 'cut') expect(log[i - 1]?.op).toBe('setPreview');
    });
    const cuts = log.flatMap((e, i) => (e.op === 'cut' ? [(log[i - 1] as { input: number }).input] : []));
    expect(cuts.sort()).toEqual([1, 4]);
    runtime.stop();
    await m.stop();
  });
});
