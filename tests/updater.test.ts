// 자동 업데이트: GitHub 릴리스 고르기 · 내려받기(SHA-256 확인) · 설치 프로그램 실행 · 종료 요청 · 다시 켜진 뒤 결과
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareVersions, parseVersion } from '../src/shared/update';
import {
  HISTORY_FILE,
  PENDING_FILE,
  STOP_FILE,
  Updater,
  detectInstall,
  pickUpdates,
  registerUpdateRoutes,
  releaseNotes,
  sha256FromDigest,
  updateCheckEnabled,
  type GhRelease,
  type InstallerProcess,
  type UpdaterOptions,
} from '../src/server/updater';

const PAYLOAD = Buffer.from('MZ fake CamCue installer '.repeat(5000));
const SHA = createHash('sha256').update(PAYLOAD).digest('hex');

const asset = (v: string, over: Partial<GhRelease['assets'] extends (infer A)[] | undefined ? A : never> = {}) => ({
  name: `CamCue-Setup-v${v}-win-x64.exe`,
  size: PAYLOAD.length,
  digest: `sha256:${SHA}`,
  browser_download_url: `https://example.test/dl/CamCue-Setup-v${v}-win-x64.exe`,
  state: 'uploaded',
  ...over,
});
const release = (v: string, over: Partial<GhRelease> = {}): GhRelease => ({
  tag_name: `v${v}`,
  name: `CamCue v${v}`,
  body: `## 다운로드\n\n| 파일 | 용도 |\n|---|---|\n\n## 변경 사항\n\n### 추가\n- **새 기능** v${v} \`코드\`\n`,
  draft: false,
  html_url: `https://github.com/x/y/releases/tag/v${v}`,
  published_at: '2026-12-10T00:00:00Z',
  assets: [asset(v), { name: `CamCue-portable-v${v}-win-x64.zip`, size: 1, browser_download_url: 'https://example.test/z.zip' }],
  ...over,
});

describe('버전 비교', () => {
  it('parseVersion / compareVersions', () => {
    expect(parseVersion('v0.1.7')).toEqual([0, 1, 7]);
    expect(parseVersion('0.1')).toBeNull();
    expect(parseVersion('0.1.7-beta')).toBeNull();
    expect(compareVersions('0.1.10', '0.1.9')).toBe(1);
    expect(compareVersions('0.2.0', '0.10.0')).toBe(-1);
    expect(compareVersions('1.0.0', 'v1.0.0')).toBe(0);
    expect(compareVersions('abc', '0.1.0')).toBe(0);
  });
});

describe('릴리스 고르기', () => {
  it('지금보다 새 버전 중 설치 파일이 다 올라온 것만, 새 것부터', () => {
    const list = pickUpdates(
      [
        release('0.1.6'),
        release('0.1.9', { draft: true }),
        release('0.1.8'),
        release('0.2.0', { assets: [asset('0.2.0', { state: 'starter' })] }), // 올리는 중
        release('0.1.7'),
        release('0.3.0', { assets: [asset('0.2.9')] }), // 파일 이름 버전이 다름
        release('0.1.10'),
        { tag_name: 'nightly', html_url: 'x' } as GhRelease,
      ],
      '0.1.6',
    );
    expect(list.map((c) => c.version)).toEqual(['0.1.10', '0.1.8', '0.1.7']);
    expect(pickUpdates([release('0.1.6')], '0.1.6')).toEqual([]);
    expect(() => pickUpdates({ message: 'Not Found' }, '0.1.6')).toThrow();
  });

  it('릴리스 본문에서 변경 사항만 일반 텍스트로', () => {
    expect(releaseNotes(release('0.1.7').body)).toBe('추가\n- 새 기능 v0.1.7 코드');
    expect(releaseNotes('그냥 글')).toBe('그냥 글');
    expect(releaseNotes(null)).toBe('');
  });

  it('digest 형식', () => {
    expect(sha256FromDigest(`sha256:${SHA.toUpperCase()}`)).toBe(SHA);
    expect(sha256FromDigest('md5:abc')).toBeNull();
    expect(sha256FromDigest(null)).toBeNull();
  });
});

describe('설치 형태 판단', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'camcue-install-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('소스 실행 / 포터블 / 설치판', () => {
    expect(detectInstall(dir, 'win32')).toEqual({ mode: 'dev', root: null });
    writeFileSync(join(dir, 'CamCue.cmd'), '');
    mkdirSync(join(dir, 'app'));
    expect(detectInstall(dir, 'win32')).toEqual({ mode: 'portable', root: dir });
    writeFileSync(join(dir, 'unins000.exe'), '');
    expect(detectInstall(dir, 'win32')).toEqual({ mode: 'installed', root: dir });
    // 설치 프로그램은 Windows 전용
    expect(detectInstall(dir, 'linux').mode).toBe('portable');
  });

  it('확인 켜고 끄기', () => {
    expect(updateCheckEnabled(undefined, 'installed')).toBe(true);
    expect(updateCheckEnabled('0', 'installed')).toBe(false);
    expect(updateCheckEnabled(undefined, 'dev')).toBe(false);
    expect(updateCheckEnabled('1', 'dev')).toBe(true);
  });
});

/** 가짜 GitHub: 릴리스 목록 + 설치 파일 */
function fakeGitHub(releases: unknown, payload = PAYLOAD) {
  const calls: string[] = [];
  const fn = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/releases?')) return new Response(JSON.stringify(releases), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/dl/')) return new Response(payload, { status: 200, headers: { 'content-length': String(payload.length) } });
    return new Response('not found', { status: 404 });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

class FakeInstaller extends EventEmitter implements InstallerProcess {
  unref() {}
}

describe('업데이트 진행', () => {
  let root: string;
  let data: string;
  let spawned: Array<{ file: string; args: string[]; proc: FakeInstaller }>;
  let stops: number;
  let busy: string | null;
  const PID = 4242;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'camcue-root-'));
    data = mkdtempSync(join(tmpdir(), 'camcue-data-'));
    spawned = [];
    stops = 0;
    busy = null;
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  });

  const make = (over: Partial<UpdaterOptions> = {}) =>
    new Updater({
      current: '0.1.7',
      mode: 'installed',
      installRoot: root,
      dataDir: data,
      pid: PID,
      stopPollMs: 10,
      busy: () => busy,
      onStopRequested: () => stops++,
      spawn: (file, args) => {
        const proc = new FakeInstaller();
        spawned.push({ file, args, proc });
        return proc;
      },
      ...over,
    });

  const waitFor = async (cond: () => boolean, ms = 2000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('시간 초과');
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  it('새 버전 확인 → 상태에 표시, 인터넷 오류여도 이전 결과 유지', async () => {
    const gh = fakeGitHub([release('0.1.8'), release('0.1.7')]);
    const u = make({ fetch: gh.fetch });
    await u.check();
    const s = u.status(true);
    expect(s.latest?.version).toBe('0.1.8');
    expect(s.latest?.notes).toContain('v0.1.8');
    expect(s.canInstall).toBe(true);
    expect(s.checkError).toBeNull();
    expect(gh.calls[0]).toBe('https://api.github.com/repos/ighjwg-coder/mini-cuepilot/releases?per_page=20');

    const offline = make({
      fetch: (async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
      }) as unknown as typeof fetch,
    });
    await offline.check();
    expect(offline.status(true).checkError).toContain('인터넷');
    expect(offline.status(true).latest).toBeNull();

    // 확인했던 업데이트는 다음 확인이 실패해도 그대로
    const flaky = make({ fetch: gh.fetch });
    await flaky.check();
    (flaky as unknown as { fetchFn: typeof fetch }).fetchFn = (async () => new Response('{}', { status: 403 })) as unknown as typeof fetch;
    await flaky.check();
    expect(flaky.status(true).latest?.version).toBe('0.1.8');
    expect(flaky.status(true).checkError).toContain('한도');
  });

  it('다른 기기 · 포터블 · 행사 진행 중에는 설치 버튼 없음', async () => {
    const gh = fakeGitHub([release('0.1.8')]);
    const u = make({ fetch: gh.fetch });
    await u.check();
    expect(u.status(false).canInstall).toBe(false);
    busy = '행사 진행 중';
    expect(u.status(true).canInstall).toBe(false);
    expect(() => u.install()).toThrow('행사 진행 중');
    const p = make({ fetch: gh.fetch, mode: 'portable' });
    await p.check();
    expect(p.status(true).latest?.version).toBe('0.1.8');
    expect(p.status(true).canInstall).toBe(false);
    expect(() => p.install()).toThrow('포터블');
  });

  it('받기 → SHA-256 확인 → 무인 설치 실행 → 종료 요청 파일 → 서버 종료', async () => {
    const gh = fakeGitHub([release('0.1.8')]);
    const u = make({ fetch: gh.fetch });
    await u.check();
    u.install();
    await u.task;
    expect(spawned).toHaveLength(1);
    const { file, args } = spawned[0];
    expect(file).toBe(join(data, 'updates', 'CamCue-Setup-v0.1.8-win-x64.exe'));
    expect(readFileSync(file).equals(PAYLOAD)).toBe(true);
    expect(args).toEqual([
      '/SILENT',
      '/SUPPRESSMSGBOXES',
      '/NORESTART',
      '/NOCANCEL',
      `/DIR=${root}`,
      `/LOG=${join(data, 'updates', 'install-v0.1.8.log')}`,
      `/CAMCUEPID=${PID}`,
    ]);
    const pending = JSON.parse(readFileSync(join(data, 'updates', PENDING_FILE), 'utf8'));
    expect(pending).toMatchObject({ from: '0.1.7', to: '0.1.8', pid: PID });
    expect(u.status(true).phase).toBe('launching');
    expect(u.status(true).canInstall).toBe(false);

    // 다른 서버용 요청은 무시
    writeFileSync(join(root, STOP_FILE), '999');
    await new Promise((r) => setTimeout(r, 50));
    expect(stops).toBe(0);
    // 설치 프로그램(관리자 권한)이 내 PID 로 종료 요청
    writeFileSync(join(root, STOP_FILE), String(PID));
    await waitFor(() => stops === 1);
    expect(u.status(true).phase).toBe('stopping');
    // 그 뒤 설치 프로그램 쪽 신호는 무시 (곧 꺼짐)
    spawned[0].proc.emit('exit', 0);
    expect(u.status(true).phase).toBe('stopping');
  });

  it('실행 전부터 있던 종료 요청 파일은 무시, 새로 쓰면 반응', async () => {
    const stop = join(root, STOP_FILE);
    writeFileSync(stop, String(PID));
    utimesSync(stop, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const u = make({ fetch: fakeGitHub([release('0.1.8')]).fetch });
    await u.check();
    u.install();
    await u.task;
    await new Promise((r) => setTimeout(r, 60));
    expect(stops).toBe(0);
    writeFileSync(stop, String(PID));
    await waitFor(() => stops === 1);
  });

  it('UAC 거부(종료 코드 2) → 오류 안내, 다시 시도하면 받은 파일 재사용', async () => {
    const gh = fakeGitHub([release('0.1.8')]);
    const u = make({ fetch: gh.fetch });
    await u.check();
    u.install();
    await u.task;
    spawned[0].proc.emit('exit', 2);
    const s = u.status(true);
    expect(s.phase).toBe('error');
    expect(s.message).toContain('취소');
    expect(s.canInstall).toBe(true);
    expect(existsSync(join(data, 'updates', PENDING_FILE))).toBe(false);

    const downloads = () => gh.calls.filter((c) => c.includes('/dl/')).length;
    expect(downloads()).toBe(1);
    u.install();
    await u.task;
    expect(downloads()).toBe(1);
    expect(spawned).toHaveLength(2);
    spawned[1].proc.emit('exit', 4);
    expect(u.status(true).message).toContain('종료 코드 4');
  });

  it('확인값이 다르거나 없으면 설치하지 않음', async () => {
    const bad = make({ fetch: fakeGitHub([release('0.1.8')], Buffer.from('tampered')).fetch });
    await bad.check();
    bad.install();
    await bad.task;
    expect(bad.status(true).phase).toBe('error');
    expect(bad.status(true).message).toMatch(/크기|SHA-256/);
    expect(spawned).toHaveLength(0);
    expect(existsSync(join(data, 'updates', 'CamCue-Setup-v0.1.8-win-x64.exe'))).toBe(false);
    expect(existsSync(join(data, 'updates', 'CamCue-Setup-v0.1.8-win-x64.exe.part'))).toBe(false);

    const sameSize = Buffer.alloc(PAYLOAD.length, 1);
    const tampered = make({ fetch: fakeGitHub([release('0.1.8')], sameSize).fetch });
    await tampered.check();
    tampered.install();
    await tampered.task;
    expect(tampered.status(true).message).toContain('SHA-256');

    const noDigest = make({ fetch: fakeGitHub([release('0.1.8', { assets: [asset('0.1.8', { digest: null })] })]).fetch });
    await noDigest.check();
    noDigest.install();
    await noDigest.task;
    expect(noDigest.status(true).message).toContain('확인값');
    expect(spawned).toHaveLength(0);
  });

  it('받는 사이 행사가 시작되면 설치하지 않음', async () => {
    const u = make({ fetch: fakeGitHub([release('0.1.8')]).fetch });
    await u.check();
    u.install();
    busy = '행사 진행 중에는 업데이트할 수 없습니다';
    await u.task;
    expect(spawned).toHaveLength(0);
    expect(u.status(true).phase).toBe('idle');
    expect(u.status(true).message).toContain('받아 두었습니다');
  });

  it('다시 켜진 뒤 결과: 버전이 바뀌었으면 완료, 아니면 실패 안내 (하루 지난 기록은 무시)', () => {
    const dir = join(data, 'updates');
    mkdirSync(dir, { recursive: true });
    const write = (startedAt: number) =>
      writeFileSync(join(dir, PENDING_FILE), JSON.stringify({ from: '0.1.7', to: '0.1.8', pid: 1, startedAt, log: 'C:\\log.txt' }));
    writeFileSync(join(dir, 'CamCue-Setup-v0.1.8-win-x64.exe'), 'x');

    write(Date.now());
    const done = make({ current: '0.1.8', enabled: false });
    done.start();
    expect(done.result).toMatchObject({ ok: true, from: '0.1.7', to: '0.1.8' });
    expect(done.status(true).lastResult?.message).toContain('v0.1.7 → v0.1.8');
    expect(existsSync(join(dir, PENDING_FILE))).toBe(false);
    // 다 쓴 설치 파일 정리
    expect(existsSync(join(dir, 'CamCue-Setup-v0.1.8-win-x64.exe'))).toBe(false);

    write(Date.now());
    const failed = make({ current: '0.1.7', enabled: false });
    failed.start();
    expect(failed.result?.ok).toBe(false);
    expect(failed.result?.message).toContain('C:\\log.txt');

    write(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const old = make({ current: '0.1.8', enabled: false });
    old.start();
    expect(old.result).toBeNull();
    expect(existsSync(join(dir, PENDING_FILE))).toBe(false);
  });

  it('업데이트 기록: 결과·설치 취소를 쌓아 두고 다시 켜도 유지 (새 것부터, 최대 20개)', async () => {
    const dir = join(data, 'updates');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, PENDING_FILE), JSON.stringify({ from: '0.1.6', to: '0.1.7', pid: 1, startedAt: Date.now(), log: 'x' }));
    const a = make({ fetch: fakeGitHub([release('0.1.8')]).fetch });
    a.start();
    a.stop();
    expect(a.status(true).history.map((h) => [h.ok, h.from, h.to])).toEqual([[true, '0.1.6', '0.1.7']]);
    // UAC 거부(종료 코드 2)도 기록
    await a.check();
    a.install();
    await a.task;
    spawned[0].proc.emit('exit', 2);
    expect(a.status(true).history.map((h) => [h.ok, h.to])).toEqual([
      [false, '0.1.8'],
      [true, '0.1.7'],
    ]);
    expect(a.status(true).history[0].message).toContain('취소');
    // 다시 켜도 그대로 (파일에서 읽음), 망가진 항목은 버림
    const saved = JSON.parse(readFileSync(join(dir, HISTORY_FILE), 'utf8'));
    writeFileSync(join(dir, HISTORY_FILE), JSON.stringify([...saved, { bad: 1 }, ...Array.from({ length: 30 }, () => saved[1])]));
    const b = make({ enabled: false });
    b.start();
    expect(b.status(true).history).toHaveLength(20);
    expect(b.status(true).history[0].to).toBe('0.1.8');
    // 기록 파일이 망가져도 시작은 됨
    writeFileSync(join(dir, HISTORY_FILE), '{not json');
    const c = make({ enabled: false });
    c.start();
    expect(c.status(true).history).toEqual([]);
  });

  it('지난 결과가 남아 있어도 새 업데이트를 시작하면 지움 (화면이 이번 결과를 기다리게)', async () => {
    const dir = join(data, 'updates');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, PENDING_FILE), JSON.stringify({ from: '0.1.6', to: '0.1.7', pid: 1, startedAt: Date.now(), log: 'x' }));
    const u = make({ fetch: fakeGitHub([release('0.1.8')]).fetch });
    u.start();
    u.stop();
    expect(u.status(true).lastResult?.to).toBe('0.1.7');
    await u.check();
    u.install();
    expect(u.status(true).lastResult).toBeNull();
    await u.task;
    expect(u.status(true).phase).toBe('launching');
  });

  it('시험용 비교 버전: 같은 버전도 새 버전으로 찾고, 결과는 실제 버전으로 판단', async () => {
    const u = make({ current: '0.1.8', compareAs: '0.0.1', fetch: fakeGitHub([release('0.1.8')]).fetch });
    await u.check();
    expect(u.status(true).latest?.version).toBe('0.1.8');
    expect(u.status(true).current).toBe('0.1.8');
  });

  it('API: 다른 기기·다른 사이트의 설치 요청 거부', async () => {
    const u = make({ fetch: fakeGitHub([release('0.1.8')]).fetch });
    const app = Fastify();
    registerUpdateRoutes(app, u);
    await app.ready();
    try {
      const get = await app.inject({ method: 'GET', url: '/api/update' });
      expect(get.json()).toMatchObject({ current: '0.1.7', local: true, latest: null });
      const check = await app.inject({ method: 'POST', url: '/api/update/check' });
      expect(check.json().latest.version).toBe('0.1.8');

      const remote = await app.inject({ method: 'POST', url: '/api/update/install', remoteAddress: '192.168.0.20' });
      expect(remote.statusCode).toBe(403);
      const csrf = await app.inject({ method: 'POST', url: '/api/update/install', headers: { origin: 'https://evil.example', host: 'localhost:38080' } });
      expect(csrf.statusCode).toBe(403);
      busy = '행사 진행 중';
      const blocked = await app.inject({ method: 'POST', url: '/api/update/install', headers: { origin: 'http://localhost:38080', host: 'localhost:38080' } });
      expect(blocked.statusCode).toBe(409);
      busy = null;
      const ok = await app.inject({ method: 'POST', url: '/api/update/install', headers: { origin: 'http://localhost:38080', host: 'localhost:38080' } });
      expect(ok.statusCode).toBe(202);
      expect(ok.json().phase).toBe('downloading');
      await u.task;
      expect(spawned).toHaveLength(1);
      const again = await app.inject({ method: 'POST', url: '/api/update/install' });
      expect(again.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });
});
