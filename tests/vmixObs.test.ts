// vMix · OBS 어댑터: 가짜 서버(프로토콜 문서 기준)로 컷·탈리·인증 확인
import { createHash } from 'node:crypto';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { readDeviceSettings, resolveDevices } from '../src/server/devices/config';
import { DeviceManager } from '../src/server/devices/manager';
import { executeAtemAction } from '../src/server/atem/types';
import { ObsAdapter, obsAuth } from '../src/server/devices/obs';
import { parseVmixTally, VmixAdapter } from '../src/server/devices/vmix';
import { SECRET_MASK } from '../src/shared/devices';

const until = async (fn: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('시간 초과');
    await new Promise((r) => setTimeout(r, 5));
  }
};

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/**
 * 가짜 vMix (TCP API 문서 기준).
 *  - 응답은 respondMs 뒤에 보냄 → 응답을 받기 전에 다음 요청이 오면 overlaps 에 셈 (문서: 응답 전 다음 요청 금지)
 *  - previewDelayMs: PreviewInput 은 "OK" 응답을 먼저 하고 미리보기는 그만큼 뒤에 바꿈.
 *    vMix 문서에 처리 시점이 나와 있지 않아 OBS 와 같은 최악의 경우를 흉내. -1 이면 끝내 안 바꿈
 *  - Cut·Transition1 = 미리보기를 출력으로 (둘이 맞바뀜), CutDirect Input=n = 미리보기는 그대로 n 을 출력으로
 *  - xmlText / cutDirect: false 면 그 명령에 ER (못 쓰는 vMix 흉내), silent 에 든 줄은 응답 안 함
 * switches 에는 출력이 바뀔 때마다 { fn, input }
 */
function fakeVmix(
  inputs = 10,
  opts: { previewDelayMs?: number; respondMs?: number; xmlText?: boolean; cutDirect?: boolean; silent?: string[] } = {},
) {
  const state = {
    program: 1,
    preview: 2,
    received: [] as string[],
    subscribed: new Set<Socket>(),
    connections: 0,
    overlaps: 0,
    switches: [] as Array<{ fn: string; input: number }>,
  };
  const tally = () => Array.from({ length: inputs }, (_, i) => (i + 1 === state.program ? '1' : i + 1 === state.preview ? '2' : '0')).join('');
  const push = () => state.subscribed.forEach((s) => s.write(`TALLY OK ${tally()}\r\n`));
  const toProgram = (fn: string, input: number, swap: boolean) => {
    const old = state.program;
    state.program = input;
    if (swap) state.preview = old;
    state.switches.push({ fn, input });
    push();
  };
  const handle = (sock: Socket, line: string): string => {
    if (line === 'SUBSCRIBE TALLY') {
      state.subscribed.add(sock);
      return 'SUBSCRIBE OK TALLY';
    }
    if (line === 'TALLY') return `TALLY OK ${tally()}`;
    if (line.startsWith('XMLTEXT ')) {
      if (opts.xmlText === false) return 'XMLTEXT ER Unknown command';
      const path = line.slice('XMLTEXT '.length);
      if (path === 'vmix/preview') return `XMLTEXT OK ${state.preview}`;
      if (path === 'vmix/active') return `XMLTEXT OK ${state.program}`;
      return 'XMLTEXT ER Not found';
    }
    const m = /^FUNCTION (\w+)(?: Input=(\d+))?$/.exec(line);
    if (!m) return 'FUNCTION ER Unknown';
    const [, fn, arg] = m;
    const n = Number(arg);
    if (arg && n > inputs) return 'FUNCTION ER Input not found';
    switch (fn) {
      case 'PreviewInput': {
        const delay = opts.previewDelayMs ?? 0;
        const apply = () => {
          state.preview = n;
          push();
        };
        if (delay === 0) apply();
        else if (delay > 0) setTimeout(apply, delay);
        return 'FUNCTION OK Completed';
      }
      case 'CutDirect':
        if (opts.cutDirect === false) return 'FUNCTION ER Unknown function';
        toProgram(fn, n, false);
        return 'FUNCTION OK Completed';
      case 'Cut':
      case 'Transition1':
        toProgram(fn, state.preview, true);
        return 'FUNCTION OK Completed';
      default:
        return 'FUNCTION ER Unknown function';
    }
  };
  const server: Server = createServer((sock) => {
    state.connections++;
    sock.on('error', () => {});
    sock.write('VERSION OK 27.0.0.49\r\n');
    let buf = '';
    let busy = false;
    sock.on('data', (d) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        state.received.push(line);
        if (busy) state.overlaps++;
        if (opts.silent?.includes(line)) continue;
        busy = true;
        const reply = handle(sock, line);
        setTimeout(() => {
          busy = false;
          if (!sock.destroyed) sock.write(`${reply}\r\n`);
        }, opts.respondMs ?? 0);
      }
    });
  });
  return { server, state, push };
}

const listen = (server: Server) => new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));

async function vmixWith(fake: ReturnType<typeof fakeVmix>, opts: Partial<ConstructorParameters<typeof VmixAdapter>[0]> = {}) {
  const port = await listen(fake.server);
  cleanups.push(() => new Promise((r) => fake.server.close(r)));
  const vmix = new VmixAdapter({ host: '127.0.0.1', port, camInputs: [1, 2, 3, 4, 5], ...opts });
  cleanups.push(() => vmix.disconnect());
  await vmix.connect();
  await until(() => vmix.status().programInput !== null);
  return vmix;
}

describe('vMix', () => {
  it('parseVmixTally: 0 꺼짐 / 1 PGM / 2 PVW (입력 1번부터)', () => {
    expect(parseVmixTally('0121')).toEqual({ program: [2, 4], preview: [3] });
  });

  it('탈리를 CAM 번호로, 컷 = CutDirect(그 입력을 바로 출력), AUTO = 미리보기 확인 후 Transition1, 요청은 하나씩', async () => {
    const fake = fakeVmix(10, { respondMs: 5 });
    // CAM1 = 입력 3, CAM2 = 입력 1, CAM3 = 입력 2
    const vmix = await vmixWith(fake, { camInputs: [3, 1, 2] });
    expect(vmix.status()).toMatchObject({ mode: 'vmix', connected: true, model: 'vMix 27.0.0.49', programInput: 2, previewInput: 3, onAirInputs: [2] });

    await vmix.setPreview(1);
    await vmix.cut();
    expect(fake.state.switches).toEqual([{ fn: 'CutDirect', input: 3 }]);
    await until(() => vmix.status().programInput === 1);
    expect(fake.state.received).toEqual(expect.arrayContaining(['FUNCTION PreviewInput Input=3', 'FUNCTION CutDirect Input=3']));

    await vmix.setPreview(3);
    await vmix.autoTransition();
    expect(fake.state.switches.at(-1)).toEqual({ fn: 'Transition1', input: 2 });
    expect(fake.state.received.slice(-3)).toEqual(['XMLTEXT vmix/active', 'XMLTEXT vmix/preview', 'FUNCTION Transition1']);
    expect(fake.state.overlaps).toBe(0);

    // 운영자가 vMix 에서 직접 입력 7 (PPT) 로 컷
    fake.state.program = 7;
    fake.push();
    await until(() => vmix.status().onAirInputs?.length === 0);
    expect(vmix.status().programInput).toBeNull();
  });

  it('미리보기를 늦게 바꾸는 vMix 라도 지정한 카메라가 나감 (시험 컷·큐 연속 GO·AUTO)', async () => {
    const fake = fakeVmix(10, { previewDelayMs: 60 });
    const vmix = await vmixWith(fake); // PGM 1, PVW 2
    await vmix.setPreview(3); // 시험 컷: 미리보기 지정 직후 컷
    await vmix.cut();
    expect(fake.state.switches).toEqual([{ fn: 'CutDirect', input: 3 }]);
    for (const cam of [5, 2, 4]) {
      await executeAtemAction(vmix, cam, { kind: 'cut' });
      expect(fake.state.program).toBe(cam);
    }
    await executeAtemAction(vmix, 1, { kind: 'auto' }); // 미리보기가 1 로 바뀐 것을 확인한 뒤 Transition1
    expect(fake.state.switches.at(-1)).toEqual({ fn: 'Transition1', input: 1 });
    expect(fake.state.program).toBe(1);
    expect(fake.state.overlaps).toBe(0);
  });

  it('이미 출력 중인 카메라로 AUTO → 트랜지션을 보내지 않음 (안 바뀐 미리보기가 나가는 것 방지)', async () => {
    const fake = fakeVmix(10, { previewDelayMs: 60 });
    const vmix = await vmixWith(fake); // PGM 1, PVW 2
    await executeAtemAction(vmix, 1, { kind: 'auto' });
    expect(fake.state.switches).toEqual([]);
    expect(fake.state.program).toBe(1);
  });

  it('미리보기가 끝내 안 바뀌면 AUTO 를 보내지 않고 오류', async () => {
    const fake = fakeVmix(10, { previewDelayMs: -1 });
    const vmix = await vmixWith(fake, { previewConfirmMs: 150 });
    await expect(executeAtemAction(vmix, 3, { kind: 'auto' })).rejects.toThrow('바뀌지 않아 AUTO 전환을 보내지 않았습니다');
    expect(fake.state.switches).toEqual([]);
    expect(fake.state.program).toBe(1);
  });

  it('CutDirect 가 없는 vMix 는 미리보기를 확인한 뒤 Cut', async () => {
    const fake = fakeVmix(10, { previewDelayMs: 40, cutDirect: false });
    const vmix = await vmixWith(fake);
    await executeAtemAction(vmix, 3, { kind: 'cut' });
    await executeAtemAction(vmix, 4, { kind: 'cut' });
    expect(fake.state.switches).toEqual([
      { fn: 'Cut', input: 3 },
      { fn: 'Cut', input: 4 },
    ]);
  });

  it('XMLTEXT 를 못 쓰는 vMix 는 탈리로 미리보기를 확인', async () => {
    const fake = fakeVmix(10, { previewDelayMs: 40, xmlText: false });
    const vmix = await vmixWith(fake);
    await executeAtemAction(vmix, 3, { kind: 'auto' });
    expect(fake.state.switches).toEqual([{ fn: 'Transition1', input: 3 }]);
  });

  it('응답이 없으면 실패로 끝내고 다시 연결 (늦은 응답이 다음 요청의 응답으로 짝지어지지 않게)', async () => {
    const fake = fakeVmix(10, { silent: ['FUNCTION PreviewInput Input=4'] });
    const vmix = await vmixWith(fake, { timeoutMs: 300, retryMs: 30 });
    await expect(vmix.setPreview(4)).rejects.toThrow('응답 없음');
    await until(() => fake.state.connections === 2 && vmix.status().connected && vmix.status().programInput === 1);
    await executeAtemAction(vmix, 3, { kind: 'cut' });
    expect(fake.state.program).toBe(3);
  });

  it('vMix 오류 응답은 명령 실패로, 매핑 없는 카메라는 보내기 전에 오류', async () => {
    const fake = fakeVmix(4);
    const vmix = await vmixWith(fake, { camInputs: [1, 9] });
    await expect(vmix.setPreview(2)).rejects.toThrow('Input not found');
    await expect(vmix.setPreview(5)).rejects.toThrow('VMIX_CAM_INPUTS');
    expect(vmix.capabilities().cameras).toEqual([1, 2]);
  });

  it('vMix 가 꺼졌다 켜지면 다시 연결', async () => {
    const fake = fakeVmix();
    const vmix = await vmixWith(fake, { camInputs: [1, 2], retryMs: 30 });
    expect(vmix.status().programInput).toBe(1);
    fake.state.subscribed.forEach((s) => s.destroy());
    await until(() => !vmix.status().connected);
    expect(vmix.status().lastError).toContain('끊김');
    await until(() => vmix.status().connected && vmix.status().programInput === 1);
  });
});

/**
 * 가짜 OBS (obs-websocket 5): 실제 OBS 처럼
 *  - 미리보기 변경·트랜지션 변경·스튜디오 모드 전환 버튼은 "응답 먼저, 처리는 나중"(UI 스레드 대기열)
 *  - 프로그램 장면 변경(SetCurrentProgramScene)은 대기열을 먼저 처리한 뒤 실행하고 응답 (OBS 의 BlockingQueued 호출)
 *  - RequestBatch(op 8)는 차례로 실행, Sleep 지원
 * switches 에는 프로그램이 바뀔 때마다 그때의 트랜지션을 기록
 */
async function fakeObs(password?: string, uiDelayMs = 25) {
  const scenes = new Set(['CAM 1', 'CAM 2', 'CAM 3', 'CAM 5', 'Jib', 'PPT']);
  const transitions = [
    { transitionName: '자르기', transitionKind: 'cut_transition', transitionFixed: true, transitionConfigurable: false },
    { transitionName: '서서히 사라지기', transitionKind: 'fade_transition', transitionFixed: false, transitionConfigurable: false },
  ];
  const state = {
    program: 'CAM 1',
    preview: 'CAM 2',
    studio: true,
    transition: '서서히 사라지기',
    requests: [] as Array<{ type: string; data?: any }>,
    switches: [] as Array<{ scene: string; transition: string }>,
  };
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((r) => wss.once('listening', r));
  const clients = new Set<WebSocket>();
  const event = (eventType: string, eventData: object) =>
    clients.forEach((c) => c.send(JSON.stringify({ op: 5, d: { eventType, eventIntent: 4, eventData } })));

  // OBS UI 스레드 대기열
  const ui: Array<() => void> = [];
  let uiTimer: NodeJS.Timeout | null = null;
  const flushUi = () => {
    if (uiTimer) clearTimeout(uiTimer);
    uiTimer = null;
    for (const op of ui.splice(0)) op();
  };
  const queueUi = (op: () => void) => {
    ui.push(op);
    if (!uiTimer) uiTimer = setTimeout(flushUi, uiDelayMs);
  };
  const setProgram = (scene: string) => {
    state.program = scene;
    state.switches.push({ scene, transition: state.transition });
    event('CurrentProgramSceneChanged', { sceneName: scene });
  };

  type Result = { requestStatus: { result: boolean; code: number; comment?: string }; responseData: object };
  const fail = (code: number, comment: string): Result => ({ requestStatus: { result: false, code, comment }, responseData: {} });
  const handle = async (type: string, data: any): Promise<Result> => {
    state.requests.push({ type, data });
    const ok = (responseData: object = {}): Result => ({ requestStatus: { result: true, code: 100 }, responseData });
    switch (type) {
      case 'GetCurrentProgramScene':
        return ok({ currentProgramSceneName: state.program });
      case 'GetStudioModeEnabled':
        return ok({ studioModeEnabled: state.studio });
      case 'GetCurrentPreviewScene':
        return state.studio ? ok({ currentPreviewSceneName: state.preview }) : fail(506, 'Studio mode is not active.');
      case 'GetSceneTransitionList': {
        const cur = transitions.find((t) => t.transitionName === state.transition)!;
        return ok({ currentSceneTransitionName: cur.transitionName, currentSceneTransitionKind: cur.transitionKind, transitions });
      }
      case 'SetCurrentSceneTransition':
        if (!transitions.some((t) => t.transitionName === data.transitionName)) return fail(600, 'No transition was found');
        queueUi(() => (state.transition = data.transitionName));
        return ok();
      case 'SetCurrentPreviewScene':
        if (!state.studio) return fail(506, 'Studio mode is not active.');
        if (!scenes.has(data.sceneName)) return fail(600, `No source was found by the name of \`${data.sceneName}\`.`);
        queueUi(() => {
          state.preview = data.sceneName;
          event('CurrentPreviewSceneChanged', { sceneName: state.preview });
        });
        return ok();
      case 'SetCurrentProgramScene':
        if (!scenes.has(data.sceneName)) return fail(600, `No source was found by the name of \`${data.sceneName}\`.`);
        flushUi(); // 앞서 대기열에 들어간 것부터 처리된 뒤 실행
        setProgram(data.sceneName);
        return ok();
      case 'TriggerStudioModeTransition':
        if (!state.studio) return fail(506, 'Studio mode is not active.');
        queueUi(() => setProgram(state.preview));
        return ok();
      case 'Sleep':
        await new Promise((r) => setTimeout(r, data.sleepMillis));
        return ok();
      default:
        return fail(204, 'Unknown request type');
    }
  };

  wss.on('connection', (ws) => {
    const salt = 'c2FsdA==';
    const challenge = 'Y2hhbGxlbmdl';
    ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.5.2', rpcVersion: 1, ...(password ? { authentication: { salt, challenge } } : {}) } }));
    ws.on('message', async (raw) => {
      const { op, d } = JSON.parse(raw.toString());
      if (op === 1) {
        if (password && d.authentication !== obsAuth(password, salt, challenge)) return ws.close(4009, 'Authentication failed.');
        clients.add(ws);
        ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        return;
      }
      if (op === 6) {
        const r = await handle(d.requestType, d.requestData);
        ws.send(JSON.stringify({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, ...r } }));
        return;
      }
      if (op === 8) {
        const results = [];
        for (const q of d.requests) results.push({ requestType: q.requestType, ...(await handle(q.requestType, q.requestData)) });
        ws.send(JSON.stringify({ op: 9, d: { requestId: d.requestId, results } }));
      }
    });
  });
  const port = (wss.address() as AddressInfo).port;
  cleanups.push(() => {
    flushUi();
    return new Promise((r) => wss.close(r));
  });
  return { port, state, event, wss, flushUi };
}

describe('OBS', () => {
  it('obsAuth: base64(sha256(base64(sha256(pw+salt)) + challenge))', () => {
    // obs-websocket 문서 방식대로 node crypto 로 직접 계산한 값과 비교
    const secret = createHash('sha256').update('pwsalt').digest('base64');
    expect(obsAuth('pw', 'salt', 'ch')).toBe(createHash('sha256').update(secret + 'ch').digest('base64'));
  });

  it('스튜디오 모드: 미리보기 지정 직후 컷 → 지정한 카메라가 나감 (OBS 가 미리보기를 늦게 바꿔도)', async () => {
    const fake = await fakeObs('secret');
    const obs = new ObsAdapter({ host: '127.0.0.1', port: fake.port, password: 'secret', camScenes: ['CAM 1', 'CAM 2', 'Jib'] });
    cleanups.push(() => obs.disconnect());
    await obs.connect();
    expect(obs.status()).toMatchObject({ mode: 'obs', connected: true, programInput: 1, previewInput: 2, onAirInputs: [1] });
    expect(obs.status().model).toContain('스튜디오 모드');

    // 시험 컷·큐 컷과 같은 순서: setPreview → 바로 cut (미리보기 이벤트를 기다리지 않음)
    await obs.setPreview(3);
    await obs.cut();
    expect(fake.state.program).toBe('Jib');
    expect(fake.state.switches.at(-1)).toEqual({ scene: 'Jib', transition: '자르기' }); // 컷 = 즉시
    await until(() => fake.state.transition === '서서히 사라지기'); // OBS 트랜지션은 원래대로
    await until(() => obs.status().programInput === 3);

    // 연달아 여러 카메라 (앞 컷의 "트랜지션 원래대로" 가 OBS 줄에 남아 있어도 매번 즉시 컷)
    for (const cam of [1, 2, 3, 1]) {
      await obs.setPreview(cam);
      await obs.cut();
      expect(fake.state.switches.at(-1)).toEqual({ scene: ['CAM 1', 'CAM 2', 'Jib'][cam - 1], transition: '자르기' });
    }
    await until(() => fake.state.transition === '서서히 사라지기');

    // AUTO = OBS 에서 고른 트랜지션 그대로
    await obs.setPreview(2);
    await obs.autoTransition();
    expect(fake.state.switches.at(-1)).toEqual({ scene: 'CAM 2', transition: '서서히 사라지기' });
    await until(() => obs.status().programInput === 2);

    // 운영자가 OBS 에서 PPT 장면으로 전환 → 카메라 아님
    fake.event('CurrentProgramSceneChanged', { sceneName: 'PPT' });
    await until(() => obs.status().programInput === null);
    expect(obs.status().onAirInputs).toEqual([]);
  });

  it('현재 트랜지션이 이미 자르기면 장면만 바꿈, setPreview 없는 컷은 OBS 미리보기 장면', async () => {
    const fake = await fakeObs();
    fake.state.transition = '자르기';
    const obs = new ObsAdapter({ host: '127.0.0.1', port: fake.port, camScenes: ['CAM 1', 'CAM 2', 'Jib'] });
    cleanups.push(() => obs.disconnect());
    await obs.connect();
    await obs.cut(); // 미리보기 = CAM 2
    expect(fake.state.program).toBe('CAM 2');
    expect(fake.state.requests.some((r) => r.type === 'SetCurrentSceneTransition')).toBe(false);
  });

  it('스튜디오 모드 꺼짐: setPreview 는 기억만, 컷 = 즉시 · AUTO = OBS 트랜지션', async () => {
    const fake = await fakeObs();
    fake.state.studio = false;
    const obs = new ObsAdapter({ host: '127.0.0.1', port: fake.port, camScenes: ['CAM 1', 'CAM 2'] });
    cleanups.push(() => obs.disconnect());
    await obs.connect();
    expect(obs.status()).toMatchObject({ programInput: 1, previewInput: null });
    await obs.setPreview(2);
    expect(obs.status().previewInput).toBe(2);
    expect(fake.state.requests.some((r) => r.type === 'SetCurrentPreviewScene')).toBe(false);
    await obs.autoTransition();
    expect(fake.state.switches.at(-1)).toEqual({ scene: 'CAM 2', transition: '서서히 사라지기' });
    await until(() => obs.status().programInput === 2 && obs.status().previewInput === null);
    await obs.setPreview(1);
    await obs.cut();
    expect(fake.state.switches.at(-1)).toEqual({ scene: 'CAM 1', transition: '자르기' });
    await until(() => fake.state.transition === '서서히 사라지기');
    await expect(obs.cut()).rejects.toThrow('지정되지 않음'); // 다음 카메라 없음
  });

  it('DSK·매크로 큐: 카메라만 전환하고 "건너뜀" 안내 (실패 아님)', async () => {
    const fake = await fakeObs();
    const obs = new ObsAdapter({ host: '127.0.0.1', port: fake.port, camScenes: ['CAM 1', 'CAM 2'] });
    cleanups.push(() => obs.disconnect());
    await obs.connect();
    const notice = await executeAtemAction(obs, 2, { kind: 'dsk', keyer: 1, onAir: true });
    expect(notice).toMatch(/OBS 에는 DSK 가 없어 DSK 1 켜기는 건너뜀/);
    expect(fake.state.program).toBe('CAM 2');
    await until(() => obs.status().programInput === 2);
    // 이미 그 카메라면 컷 없이 안내만
    const before = fake.state.switches.length;
    expect(await executeAtemAction(obs, 2, { kind: 'macro', index: 3 })).toMatch(/매크로 3/);
    expect(fake.state.switches.length).toBe(before);
    expect(await executeAtemAction(obs, 1, { kind: 'cut' })).toBeNull();
  });

  it('비밀번호 틀림 / 없음 → 알아볼 수 있는 오류', async () => {
    const fake = await fakeObs('secret');
    const wrong = new ObsAdapter({ host: '127.0.0.1', port: fake.port, password: 'nope', camScenes: ['CAM 1'], retryMs: 60_000 });
    cleanups.push(() => wrong.disconnect());
    await expect(wrong.connect()).rejects.toThrow('비밀번호가 맞지 않습니다');
    const none = new ObsAdapter({ host: '127.0.0.1', port: fake.port, camScenes: ['CAM 1'], retryMs: 60_000 });
    cleanups.push(() => none.disconnect());
    await expect(none.connect()).rejects.toThrow('OBS_PASSWORD');
  });

  it('OBS 오류 응답은 명령 실패로 (트랜지션은 원래대로)', async () => {
    const fake = await fakeObs();
    const obs = new ObsAdapter({ host: '127.0.0.1', port: fake.port, camScenes: ['CAM 1', 'NOPE'] });
    cleanups.push(() => obs.disconnect());
    await obs.connect();
    await expect(obs.setPreview(2)).rejects.toThrow('No source was found'); // 스튜디오 모드: 미리보기 지정부터 실패
    expect(fake.state.program).toBe('CAM 1');
    fake.state.studio = false;
    fake.event('StudioModeStateChanged', { studioModeEnabled: false });
    await until(() => !obs.status().model?.includes('스튜디오'));
    await obs.setPreview(2);
    await expect(obs.cut()).rejects.toThrow('No source was found');
    await until(() => fake.state.transition === '서서히 사라지기');
    expect(fake.state.program).toBe('CAM 1');
  });
});

describe('vMix · OBS 설정', () => {
  it('SWITCHER=vmix / obs 해석', () => {
    expect(resolveDevices(readDeviceSettings({ SWITCHER: 'vmix', VMIX_HOST: '192.168.0.10:8100', VMIX_CAM_INPUTS: '3,0,5', VMIX_TALLY_ONLY: '1' })).switcher).toEqual({
      kind: 'vmix',
      host: '192.168.0.10',
      port: 8100,
      camInputs: [3, 0, 5],
      tallyOnly: true,
    });
    const obs = resolveDevices(readDeviceSettings({ SWITCHER: 'obs', OBS_HOST: '127.0.0.1', OBS_PASSWORD: 'pw', OBS_CAM_SCENES: 'Cam A, ,Jib' }));
    expect(obs.errors).toEqual([]);
    expect(obs.switcher).toEqual({ kind: 'obs', host: '127.0.0.1', password: 'pw', camScenes: ['Cam A', '', 'Jib'], tallyOnly: false });
    expect(resolveDevices(readDeviceSettings({ SWITCHER: 'obs' })).errors[0]).toContain('OBS_HOST');
    expect(resolveDevices(readDeviceSettings({ SWITCHER: 'obs', OBS_HOST: 'x', OBS_CAM_SCENES: 'A,A' })).errors[0]).toContain('같은 장면');
    expect(resolveDevices(readDeviceSettings({ SWITCHER: 'vmix', VMIX_HOST: 'a b' })).errors[0]).toContain('VMIX_HOST');
  });

  it('mock → 가상 스위처, 탈리만 읽기 → 컷 안 보냄, 비밀번호는 화면에 가림', async () => {
    const env: NodeJS.ProcessEnv = { SWITCHER: 'obs', OBS_HOST: 'mock', OBS_PASSWORD: 'pw', OBS_TALLY_ONLY: '1' };
    const dm = new DeviceManager({ env, configPath: null });
    cleanups.push(() => dm.stop());
    await dm.start();
    await until(() => dm.switcher.status().connected);
    expect(dm.switcher.status()).toMatchObject({ mode: 'mock', tallyOnly: true });
    const snap = dm.snapshot({ program: null, preview: null, onAir: [], source: 'engine' });
    expect(snap.settings.OBS_PASSWORD).toBe(SECRET_MASK);
    // 가린 값을 그대로 저장하면 비밀번호 유지, 새 값이면 교체
    await dm.apply({ ...snap.settings });
    expect(dm.config.switcher).toMatchObject({ kind: 'obs', password: 'pw' });
    await dm.apply({ OBS_PASSWORD: 'new' });
    expect(dm.config.switcher).toMatchObject({ password: 'new' });
  });
});
