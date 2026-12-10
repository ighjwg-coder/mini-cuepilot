// 자동 업데이트 (Windows 설치판)
//  1. GitHub Releases 에서 새 버전 확인 — 시작 10초 뒤, 그다음 6시간마다, 화면의 [지금 확인]
//     (모든 릴리스가 Pre-release 라 /releases/latest 는 쓸 수 없음 → 목록에서 가장 높은 버전)
//  2. 캠큐 PC 화면에서 [업데이트] → 설치 파일을 받아 크기·SHA-256(GitHub 가 알려 주는 값) 확인 → 무인 설치(/SILENT) 실행
//     → Windows 권한 확인(UAC) "예" → 설치 프로그램이 설치 폴더에 update-stop 파일(내용 = 서버 PID)을 만들어 종료를 요청
//     → 서버는 정리 후 종료(코드 0 → 런처 CamCue.cmd 도 끝남) → 파일 교체 → 설치 프로그램이 CamCue.cmd --after-update 로 다시 실행
//  3. 다시 켜진 서버가 pending.json 으로 결과(성공/실패)를 화면에 알림
// 행사 진행 중(큐 ON AIR)에는 설치를 시작하지 않는다. 포터블은 알림 + 내려받기 링크만.
// 설치 프로그램과의 약속(/CAMCUEPID=, update-stop, --after-update)은 installer/CamCue.iss 와 짝.
// 이전 버전 서버가 새 버전 설치 파일을 실행하므로 이름·형식을 바꾸면 업데이트가 깨진다 (docs/DECISIONS.md 16).
import { spawn as spawnProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { compareVersions, parseVersion, type UpdateMode, type UpdatePhase, type UpdateRelease, type UpdateResult, type UpdateStatus } from '../shared/update';
import { isLoopback } from './access';

export const UPDATE_REPO = 'ighjwg-coder/mini-cuepilot';
export const GITHUB_API = 'https://api.github.com';
/** 설치 프로그램 → 서버 종료 요청 파일 (설치 폴더). 내용 = 업데이트를 시작한 서버의 PID */
export const STOP_FILE = 'update-stop';
/** 설치를 시작할 때 남기는 기록 (데이터 폴더\updates). 다시 켜진 서버가 결과 판단에 사용 */
export const PENDING_FILE = 'pending.json';
/** 업데이트 기록 (데이터 폴더 updates\\ 안, 0.1.8~) */
export const HISTORY_FILE = 'history.json';
const HISTORY_MAX = 20;
/** 릴리스의 Windows 설치 파일 이름 (release.yml) */
const SETUP_ASSET = /^CamCue-Setup-v(\d+\.\d+\.\d+)-win-x64\.exe$/;

export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 10_000;
const STOP_POLL_MS = 500;
/** 내려받기 중 이 시간 동안 데이터가 안 오면 실패 */
const STALL_MS = 30_000;
const NOTES_PER_RELEASE = 3000;
const NOTES_MAX = 8000;
/** 이보다 오래된 pending.json 은 결과를 보여 주지 않고 지움 */
const RESULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface GhAsset {
  name: string;
  size: number;
  /** "sha256:<hex>" (GitHub 가 계산) */
  digest?: string | null;
  browser_download_url: string;
  state?: string;
}

export interface GhRelease {
  tag_name: string;
  name?: string | null;
  body?: string | null;
  draft?: boolean;
  html_url: string;
  published_at?: string | null;
  assets?: GhAsset[];
}

export interface UpdateCandidate {
  version: string;
  release: GhRelease;
  asset: GhAsset;
}

/** 설치 폴더 판단: CamCue.cmd 가 있으면 배포판, 그중 제거 프로그램(unins000.exe)이 있으면 설치판 */
export function detectInstall(root: string, platform: NodeJS.Platform = process.platform): { mode: UpdateMode; root: string | null } {
  if (!existsSync(join(root, 'CamCue.cmd')) || !existsSync(join(root, 'app'))) return { mode: 'dev', root: null };
  let installed = false;
  if (platform === 'win32') {
    try {
      installed = readdirSync(root).some((f) => /^unins\d{3}\.exe$/i.test(f));
    } catch {
      installed = false;
    }
  }
  return { mode: installed ? 'installed' : 'portable', root };
}

/** CAMCUE_UPDATE_CHECK: 0 = 끔, 1 = 소스 실행에서도 켬, 비움 = 배포판에서만 */
export function updateCheckEnabled(env: string | undefined, mode: UpdateMode): boolean {
  const v = (env ?? '').trim();
  if (v === '0') return false;
  return mode !== 'dev' || v === '1';
}

/** 지금보다 새 버전 중 설치 파일이 올라와 있는 릴리스 (새 것부터) */
export function pickUpdates(releases: unknown, current: string): UpdateCandidate[] {
  if (!Array.isArray(releases)) throw new Error('GitHub 응답 형식이 예상과 다릅니다');
  const out: UpdateCandidate[] = [];
  for (const r of releases as GhRelease[]) {
    if (!r || typeof r !== 'object' || r.draft || typeof r.html_url !== 'string') continue;
    const v = parseVersion(r.tag_name);
    if (!v) continue;
    const version = v.join('.');
    if (compareVersions(version, current) <= 0) continue;
    const asset = (Array.isArray(r.assets) ? r.assets : []).find(
      (a) =>
        a &&
        typeof a.name === 'string' &&
        SETUP_ASSET.exec(a.name)?.[1] === version &&
        typeof a.browser_download_url === 'string' &&
        typeof a.size === 'number' &&
        (a.state === undefined || a.state === 'uploaded'),
    );
    // 릴리스를 만든 직후 파일이 아직 올라가는 중이면 건너뜀 (다음 확인 때 잡힘)
    if (asset) out.push({ version, release: r, asset });
  }
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

/** 릴리스 본문(마크다운)에서 "## 변경 사항" 아래만 일반 텍스트로 */
export function releaseNotes(body: string | null | undefined): string {
  let t = (body ?? '').replace(/\r\n/g, '\n');
  const head = /^##\s*변경 사항\s*$/m.exec(t);
  if (head) t = t.slice(head.index + head[0].length);
  t = t
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/\[([^\]\n]+)\]\((?:https?:[^)\s]+)\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t.length > NOTES_PER_RELEASE ? `${t.slice(0, NOTES_PER_RELEASE)}…` : t;
}

function joinNotes(list: UpdateCandidate[]): string {
  const t = list
    .slice(0, 5)
    .map((c) => `v${c.version}\n${releaseNotes(c.release.body) || '(변경 내용 없음)'}`)
    .join('\n\n');
  return t.length > NOTES_MAX ? `${t.slice(0, NOTES_MAX)}…` : t;
}

/** "sha256:abc…" → 소문자 hex (형식이 다르면 null) */
export function sha256FromDigest(digest: string | null | undefined): string | null {
  const m = /^sha256:([0-9a-f]{64})$/i.exec((digest ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}

function describeError(err: unknown): string {
  const e = err as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } } | null;
  const code = e?.cause?.code ?? e?.code;
  if (e?.name === 'TimeoutError') return '응답 시간 초과 — 인터넷 연결을 확인하세요';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '인터넷에 연결되어 있지 않습니다 (GitHub 주소를 찾지 못함)';
  if (code && /^E[A-Z]+$/.test(code)) return `인터넷 연결 오류 (${code})`;
  return e?.message ?? String(err);
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

/** HTTP 응답으로 돌려줄 수 있는 업데이트 오류 */
export class UpdateError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** 설치 프로그램 프로세스 (시험에서는 가짜) */
export interface InstallerProcess {
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  unref?(): void;
}

export interface UpdaterOptions {
  /** 실행 중인 버전 (APP_VERSION) */
  current: string;
  /** 새 버전 판단에 쓸 버전 (시험용 CAMCUE_UPDATE_FAKE_VERSION). 없으면 current */
  compareAs?: string;
  mode: UpdateMode;
  /** CamCue.cmd 가 있는 설치 폴더 (설치판·포터블) */
  installRoot: string | null;
  /** 데이터 폴더(%LOCALAPPDATA%\CamCue) — 받은 설치 파일·기록은 그 아래 updates */
  dataDir: string | null;
  enabled?: boolean;
  repo?: string;
  apiBase?: string;
  fetch?: typeof fetch;
  spawn?: (file: string, args: string[]) => InstallerProcess;
  /** 지금 설치하면 안 되는 이유 (행사 진행 중). 없으면 null */
  busy?: () => string | null;
  /** 설치 프로그램이 종료를 요청함 → 서버를 정리하고 코드 0 으로 끝낼 것 */
  onStopRequested?: () => void;
  log?: (msg: string) => void;
  now?: () => number;
  pid?: number;
  firstCheckMs?: number;
  intervalMs?: number;
  stopPollMs?: number;
}

export class Updater {
  readonly mode: UpdateMode;
  readonly enabled: boolean;
  private readonly current: string;
  private readonly compareAs: string;
  private readonly installRoot: string | null;
  private readonly updatesDir: string | null;
  private readonly repo: string;
  private readonly apiBase: string;
  private readonly fetchFn: typeof fetch;
  private readonly spawnFn: (file: string, args: string[]) => InstallerProcess;
  private readonly busyFn: () => string | null;
  private readonly onStopRequested: () => void;
  private readonly log: (msg: string) => void;
  private readonly now: () => number;
  private readonly pid: number;
  private readonly timing: { first: number; interval: number; poll: number };

  private candidate: UpdateCandidate | null = null;
  private latest: UpdateRelease | null = null;
  private checkTask: Promise<void> | null = null;
  private checkedAt: number | null = null;
  private checkError: string | null = null;
  private phase: UpdatePhase = 'idle';
  private progress: { received: number; total: number } | null = null;
  private message: string | null = null;
  private lastResult: UpdateResult | null = null;
  private history: UpdateResult[] = [];
  private timers: NodeJS.Timeout[] = [];
  private stopTimer: NodeJS.Timeout | null = null;
  /** 설치 진행 (시험에서 끝날 때까지 기다리는 용도) */
  task: Promise<void> | null = null;

  constructor(o: UpdaterOptions) {
    this.current = o.current;
    this.compareAs = o.compareAs?.trim() || o.current;
    this.mode = o.mode;
    this.enabled = o.enabled ?? o.mode !== 'dev';
    this.installRoot = o.installRoot;
    this.updatesDir = o.dataDir ? join(o.dataDir, 'updates') : null;
    this.repo = o.repo ?? UPDATE_REPO;
    this.apiBase = (o.apiBase ?? GITHUB_API).replace(/\/+$/, '');
    this.fetchFn = o.fetch ?? fetch;
    this.spawnFn =
      o.spawn ??
      ((file, args) =>
        // detached: 서버가 끝나도 설치 프로그램은 계속. 창(설치 진행 표시)은 보이게
        spawnProcess(file, args, { detached: true, stdio: 'ignore', windowsHide: false }));
    this.busyFn = o.busy ?? (() => null);
    this.onStopRequested = o.onStopRequested ?? (() => {});
    this.log = o.log ?? (() => {});
    this.now = o.now ?? Date.now;
    this.pid = o.pid ?? process.pid;
    this.timing = { first: o.firstCheckMs ?? FIRST_CHECK_MS, interval: o.intervalMs ?? CHECK_INTERVAL_MS, poll: o.stopPollMs ?? STOP_POLL_MS };
  }

  /** 지난 업데이트 결과 읽기 + 주기 확인 시작 */
  start() {
    this.history = this.readHistory();
    this.readPending();
    if (!this.enabled) return;
    const first = setTimeout(() => void this.check(), this.timing.first);
    const every = setInterval(() => void this.check(), this.timing.interval);
    first.unref?.();
    every.unref?.();
    this.timers.push(first, every);
  }

  stop() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    this.clearStopTimer();
  }

  get result(): UpdateResult | null {
    return this.lastResult;
  }

  status(local: boolean): UpdateStatus {
    const busy = this.busyFn();
    return {
      current: this.current,
      mode: this.mode,
      enabled: this.enabled,
      checking: this.checkTask !== null,
      checkedAt: this.checkedAt,
      checkError: this.checkError,
      latest: this.latest,
      phase: this.phase,
      progress: this.progress ? { ...this.progress } : null,
      message: this.message,
      lastResult: this.lastResult,
      history: this.history.map((h) => ({ ...h })),
      busy,
      local,
      canInstall: local && this.cannotInstall(busy) === null,
    };
  }

  /** GitHub 에서 새 버전 확인. 실패해도 예외 없이 checkError 에 남김 (이전 결과는 유지) */
  check(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (this.checkTask) return this.checkTask;
    this.checkTask = (async () => {
      try {
        const res = await this.fetchFn(`${this.apiBase}/repos/${this.repo}/releases?per_page=20`, {
          headers: { accept: 'application/vnd.github+json', 'user-agent': `CamCue/${this.current}`, 'x-github-api-version': '2022-11-28' },
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 403 || res.status === 429) throw new Error(`GitHub 요청 한도에 걸렸습니다 (HTTP ${res.status}) — 나중에 다시 확인합니다`);
        if (!res.ok) throw new Error(`GitHub 응답 오류 (HTTP ${res.status})`);
        const list = pickUpdates(await res.json(), this.compareAs);
        const top = list[0] ?? null;
        this.candidate = top;
        this.latest = top
          ? {
              version: top.version,
              name: top.release.name?.trim() || `CamCue v${top.version}`,
              url: top.release.html_url,
              publishedAt: top.release.published_at ?? null,
              notes: joinNotes(list),
              size: top.asset.size,
            }
          : null;
        this.checkError = null;
      } catch (err) {
        this.checkError = describeError(err);
      } finally {
        this.checkedAt = this.now();
        this.checkTask = null;
      }
    })();
    return this.checkTask;
  }

  /** 설치를 시작할 수 없는 이유 (HTTP 상태 + 안내). 가능하면 null */
  private cannotInstall(busy: string | null): UpdateError | null {
    if (this.mode !== 'installed') {
      return new UpdateError(400, this.mode === 'portable' ? '포터블은 자동 설치를 하지 않습니다 — 릴리스 페이지에서 새 ZIP 을 받아 쓰세요' : '소스 실행은 자동 업데이트를 하지 않습니다');
    }
    if (!this.installRoot || !this.updatesDir) return new UpdateError(400, '설치 폴더나 데이터 폴더를 몰라 업데이트할 수 없습니다 — CamCue.cmd 로 실행하세요');
    if (this.phase === 'downloading' || this.phase === 'launching' || this.phase === 'stopping') return new UpdateError(409, '이미 업데이트를 진행 중입니다');
    if (!this.candidate) return new UpdateError(409, '새 버전이 없습니다 — [지금 확인]을 먼저 누르세요');
    if (busy) return new UpdateError(409, busy);
    return null;
  }

  /** [업데이트]: 설치 파일 받기 → 확인 → 설치 프로그램 실행. 진행은 status() 로 */
  install(): void {
    const why = this.cannotInstall(this.busyFn());
    if (why) throw why;
    const c = this.candidate!;
    // 새 시도를 시작하면 지난 업데이트 결과는 지움 (화면이 이번 결과를 기다리도록)
    this.lastResult = null;
    this.phase = 'downloading';
    this.message = '설치 파일을 받는 중…';
    this.progress = { received: 0, total: c.asset.size };
    this.task = this.runInstall(c).catch((err) => {
      this.phase = 'error';
      this.progress = null;
      this.message = err instanceof UpdateError ? err.message : `업데이트 실패: ${describeError(err)}`;
      this.log(this.message);
    });
  }

  private async runInstall(c: UpdateCandidate) {
    const file = await this.download(c);
    const busy = this.busyFn();
    if (busy) {
      // 받는 사이 행사가 시작됨 → 설치하지 않음 (받은 파일은 두었다가 다음에 바로 사용)
      this.phase = 'idle';
      this.progress = null;
      this.message = `설치 파일은 받아 두었습니다. ${busy}`;
      return;
    }
    this.launch(file, c);
  }

  private async download(c: UpdateCandidate): Promise<string> {
    const want = sha256FromDigest(c.asset.digest);
    if (!want) throw new UpdateError(502, '릴리스에 설치 파일 확인값(SHA-256)이 없어 설치하지 않습니다 — 릴리스 페이지에서 직접 받아 설치하세요');
    const dir = this.updatesDir!;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, c.asset.name);
    // 이미 받아 둔 파일이 맞으면 그대로
    if (existsSync(file) && statSync(file).size === c.asset.size && (await sha256File(file).catch(() => '')) === want) {
      this.progress = { received: c.asset.size, total: c.asset.size };
      return file;
    }
    const part = `${file}.part`;
    const ac = new AbortController();
    let stall: NodeJS.Timeout | undefined;
    const kick = () => {
      clearTimeout(stall);
      stall = setTimeout(() => ac.abort(new Error(`${STALL_MS / 1000}초 동안 받은 데이터가 없습니다 — 인터넷 연결을 확인하세요`)), STALL_MS);
    };
    try {
      kick();
      const res = await this.fetchFn(c.asset.browser_download_url, { headers: { 'user-agent': `CamCue/${this.current}` }, redirect: 'follow', signal: ac.signal });
      if (!res.ok || !res.body) throw new UpdateError(502, `설치 파일을 받지 못했습니다 (HTTP ${res.status})`);
      const total = Number(res.headers.get('content-length')) || c.asset.size;
      this.progress = { received: 0, total };
      const hash = createHash('sha256');
      const meter = new Transform({
        transform: (chunk: Buffer, _enc, cb) => {
          hash.update(chunk);
          if (this.progress) this.progress.received += chunk.length;
          kick();
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>), meter, createWriteStream(part));
      const size = statSync(part).size;
      if (size !== c.asset.size) throw new UpdateError(502, `받은 설치 파일 크기가 다릅니다 (${size} / ${c.asset.size} 바이트) — 다시 시도하세요`);
      if (hash.digest('hex') !== want) throw new UpdateError(502, '받은 설치 파일이 릴리스의 확인값(SHA-256)과 다릅니다 — 설치하지 않았습니다. 다시 시도하세요');
      renameSync(part, file);
    } catch (err) {
      rmSync(part, { force: true });
      if (ac.signal.aborted && !(err instanceof UpdateError)) throw new UpdateError(502, `설치 파일을 받지 못했습니다: ${describeError(ac.signal.reason ?? err)}`);
      throw err instanceof UpdateError ? err : new UpdateError(502, `설치 파일을 받지 못했습니다: ${describeError(err)}`);
    } finally {
      clearTimeout(stall);
    }
    this.cleanDownloads(c.asset.name);
    return file;
  }

  private launch(file: string, c: UpdateCandidate) {
    const dir = this.updatesDir!;
    const root = this.installRoot!;
    const log = join(dir, `install-v${c.version}.log`);
    const pendingPath = join(dir, PENDING_FILE);
    writeFileSync(pendingPath, JSON.stringify({ from: this.current, to: c.version, pid: this.pid, startedAt: this.now(), log }, null, 2));
    const stopPath = join(root, STOP_FILE);
    const before = fileStamp(stopPath);
    const args = ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/NOCANCEL', `/DIR=${root}`, `/LOG=${log}`, `/CAMCUEPID=${this.pid}`];
    this.phase = 'launching';
    this.progress = null;
    this.message = 'Windows 권한 확인 창에서 "예"를 누르세요. 창이 안 보이면 작업 표시줄에서 깜빡이는 방패 아이콘을 누르세요.';
    this.log(`v${c.version} 설치 프로그램 실행: ${file}`);
    let child: InstallerProcess;
    try {
      child = this.spawnFn(file, args);
    } catch (err) {
      rmSync(pendingPath, { force: true });
      throw new UpdateError(500, `설치 프로그램을 실행하지 못했습니다: ${describeError(err)}`);
    }
    child.on('error', (err) => this.installerEnded(null, err, pendingPath, log, c.version));
    child.on('exit', (code) => this.installerEnded(code, null, pendingPath, log, c.version));
    child.unref?.();
    this.stopTimer = setInterval(() => this.pollStop(stopPath, before), this.timing.poll);
    this.stopTimer.unref?.();
  }

  /** 설치 프로그램이 종료 요청 파일을 만들었는가 (내용 = 내 PID, 실행 전부터 있던 파일은 무시) */
  private pollStop(stopPath: string, before: number | null) {
    if (this.phase !== 'launching') return;
    try {
      const st = statSync(stopPath);
      if (before !== null && st.mtimeMs === before) return;
      if (readFileSync(stopPath, 'utf8').trim() !== String(this.pid)) return;
    } catch {
      return;
    }
    this.clearStopTimer();
    this.phase = 'stopping';
    this.message = '설치 중입니다 — 캠큐가 잠시 꺼졌다가 새 버전으로 다시 켜집니다. 이 화면은 저절로 다시 연결됩니다.';
    this.log('설치 프로그램이 종료를 요청 → 서버를 닫습니다');
    this.onStopRequested();
  }

  /** 서버가 아직 살아 있는데 설치 프로그램이 끝남 = 업데이트 안 됨 (UAC 거부 등) */
  private installerEnded(code: number | null, err: Error | null, pendingPath: string, log: string, to: string) {
    if (this.phase !== 'launching') return;
    this.clearStopTimer();
    rmSync(pendingPath, { force: true });
    this.phase = 'error';
    this.message = err
      ? `설치 프로그램을 실행하지 못했습니다: ${describeError(err)}`
      : code === 2
        ? '설치를 취소했습니다 (Windows 권한 확인 창에서 "아니요"를 눌렀거나 창을 닫음). 다시 하려면 [업데이트]를 누르세요.'
        : `설치 프로그램이 업데이트하지 못하고 끝났습니다 (종료 코드 ${code ?? '?'}). 설치 기록: ${log}`;
    this.log(this.message);
    this.addHistory({ ok: false, from: this.current, to, at: this.now(), message: this.message });
  }

  private clearStopTimer() {
    if (this.stopTimer) clearInterval(this.stopTimer);
    this.stopTimer = null;
  }

  private readHistory(): UpdateResult[] {
    if (!this.updatesDir) return [];
    try {
      const j: unknown = JSON.parse(readFileSync(join(this.updatesDir, HISTORY_FILE), 'utf8'));
      if (!Array.isArray(j)) return [];
      return j
        .filter(
          (h): h is UpdateResult =>
            !!h && typeof h.ok === 'boolean' && typeof h.from === 'string' && typeof h.to === 'string' && typeof h.at === 'number' && typeof h.message === 'string',
        )
        .slice(0, HISTORY_MAX);
    } catch {
      return [];
    }
  }

  /** 결과를 기록 맨 앞에 추가 (쓰기 실패는 무시 — 화면 표시만 못 함) */
  private addHistory(r: UpdateResult) {
    this.history = [r, ...this.history].slice(0, HISTORY_MAX);
    if (!this.updatesDir) return;
    try {
      mkdirSync(this.updatesDir, { recursive: true });
      writeFileSync(join(this.updatesDir, HISTORY_FILE), JSON.stringify(this.history, null, 2));
    } catch {
      // 무시
    }
  }

  /** 다시 켜진 뒤: 지난 업데이트 결과 */
  private readPending() {
    if (!this.updatesDir) return;
    const path = join(this.updatesDir, PENDING_FILE);
    if (!existsSync(path)) return;
    let j: { from?: unknown; to?: unknown; startedAt?: unknown; log?: unknown } | null = null;
    try {
      j = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      j = null;
    }
    rmSync(path, { force: true });
    if (!j || typeof j.from !== 'string' || typeof j.to !== 'string' || typeof j.startedAt !== 'number') return;
    if (this.now() - j.startedAt > RESULT_MAX_AGE_MS) return;
    const ok = compareVersions(this.current, j.to) >= 0 && parseVersion(this.current) !== null;
    this.lastResult = {
      ok,
      from: j.from,
      to: j.to,
      at: j.startedAt,
      message: ok
        ? `v${j.from} → v${this.current} 업데이트를 마쳤습니다`
        : `업데이트가 끝나지 않았습니다 (지금 v${this.current}, 받으려던 버전 v${j.to})${typeof j.log === 'string' ? ` — 설치 기록: ${j.log}` : ''}`,
    };
    this.log(this.lastResult.message);
    this.addHistory(this.lastResult);
    if (ok) this.cleanDownloads(null);
  }

  /** 받아 둔 설치 파일 정리 (keep 만 남김). 설치 기록은 최근 3개 */
  private cleanDownloads(keep: string | null) {
    if (!this.updatesDir) return;
    try {
      const files = readdirSync(this.updatesDir);
      for (const f of files) {
        if ((/^CamCue-Setup-.*\.exe(\.part)?$/i.test(f) && f !== keep) || f.endsWith('.part')) rmSync(join(this.updatesDir, f), { force: true });
      }
      const logs = files
        .filter((f) => /^install-v.*\.log$/i.test(f))
        .map((f) => ({ f, t: fileStamp(join(this.updatesDir!, f)) ?? 0 }))
        .sort((a, b) => b.t - a.t);
      for (const { f } of logs.slice(3)) rmSync(join(this.updatesDir, f), { force: true });
    } catch {
      // 정리 실패는 무시
    }
  }
}

function fileStamp(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** 브라우저 요청이면 같은 주소(Origin = Host)에서 온 것만 — 다른 사이트가 몰래 설치를 시작하지 못하게 */
function sameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export function registerUpdateRoutes(app: FastifyInstance, updater: Updater) {
  const local = (req: FastifyRequest) => isLoopback(req.socket.remoteAddress);
  app.get('/api/update', async (req) => updater.status(local(req)));
  app.post('/api/update/check', async (req) => {
    await updater.check();
    return updater.status(local(req));
  });
  app.post('/api/update/install', async (req, reply) => {
    if (!local(req)) return reply.status(403).send({ error: '업데이트는 캠큐 PC 에서만 할 수 있습니다' });
    if (!sameOrigin(req)) return reply.status(403).send({ error: '다른 사이트에서 온 요청은 받지 않습니다' });
    try {
      updater.install();
    } catch (err) {
      if (err instanceof UpdateError) return reply.status(err.status).send({ error: err.message });
      throw err;
    }
    return reply.status(202).send(updater.status(true));
  });
}
