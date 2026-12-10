// 안드로이드 CamCue 앱(WebView)이 넣어 주는 연결 객체. 브라우저에서 열면 없음.
// 앱이 화면 꺼짐 방지·전체 화면을 직접 처리하므로 "탭해서 시작" 단계가 필요 없다.
interface CamCueAppBridge {
  /** 진동 패턴(ms) — "200" 또는 "100,80,100" (진동,쉼,진동…) */
  vibrate(pattern: string): void;
  /** 앱 버전 */
  version(): string;
  /** 화면 방향 auto / portrait / landscape (v0.0.6 앱부터) */
  setOrientation?(mode: string): void;
  // ── PGM 모니터 (NDI®, v0.1.4 앱부터) ──
  /** NDI 를 쓸 수 있는 앱인가 */
  hasPgm?(): boolean;
  /** 지금 켜져 있는가 */
  pgmOn?(): boolean;
  /** 켜기/끄기 → 바뀐 상태 */
  togglePgm?(): boolean;
  /** 소스 설정 창 열기 */
  pgmSettings?(): void;
  /** 웹 화면이 [PGM] 버튼을 그렸다고 알림 (앱 자체 버튼을 숨김) */
  pgmButtonShown?(): void;
  // ── 인터컴 (v0.1.6 앱부터) ──
  hasIntercom?(): boolean;
  /** 켜기 → "ok" · "permission"(권한 묻는 중) · "error:메시지" */
  intercomStart?(): string;
  intercomStop?(): void;
  /** 말하기: off · hold(누르는 동안 — 0.5초마다 다시 불러야 유지) · latch(켜 둠). target 0 = 전체 */
  intercomTalk?(mode: string, target: number): void;
  /** 이어폰이 없을 때 스피커로 듣기 허용 */
  intercomSpeaker?(on: boolean): void;
  /** 상태 JSON (AppIntercomState) */
  intercomState?(): string;
  // ── 앱 자체 업데이트 (v0.1.7 앱부터) ──
  hasAppUpdate?(): boolean;
  /** 캠큐 PC 의 /app 에서 받아 설치 시작 (version = 서버 버전) → 상태 JSON */
  appUpdateStart?(version: string): string;
  /** 상태 JSON (AppUpdateState) */
  appUpdateState?(): string;
}

const bridge = (globalThis as { CamCueApp?: CamCueAppBridge }).CamCueApp;

export const inApp = bridge !== undefined;

export function appVersion(): string | null {
  try {
    return bridge?.version() ?? null;
  } catch {
    return null;
  }
}

/** 앱이면 앱 진동, 브라우저면 Vibration API (안드로이드 크롬, 탭 이후에만 동작) */
export function vibrate(pattern: number[]) {
  if (bridge) {
    try {
      bridge.vibrate(pattern.join(','));
    } catch {
      // 구버전 앱 등 — 무시
    }
    return;
  }
  navigator.vibrate?.(pattern);
}

/** 앱이 화면 방향 고정을 지원하는가 (구버전 앱·브라우저는 아님) */
export function canSetOrientation(): boolean {
  return typeof bridge?.setOrientation === 'function';
}

export function setOrientation(mode: 'auto' | 'portrait' | 'landscape') {
  try {
    bridge?.setOrientation?.(mode);
  } catch {
    // 구버전 앱 — 무시
  }
}

// ── PGM 모니터 (NDI®) ──
/** 이 앱이 PGM 모니터(NDI)를 지원하는가 (브라우저·구버전 앱·NDI 를 못 쓰는 기기는 false) */
export function canPgm(): boolean {
  try {
    return bridge?.hasPgm?.() === true;
  } catch {
    return false;
  }
}

export function pgmOn(): boolean {
  try {
    return bridge?.pgmOn?.() === true;
  } catch {
    return false;
  }
}

/** 켜기/끄기 → 바뀐 상태 */
export function togglePgm(): boolean {
  try {
    return bridge?.togglePgm?.() === true;
  } catch {
    return false;
  }
}

export function openPgmSettings() {
  try {
    bridge?.pgmSettings?.();
  } catch {
    // 무시
  }
}

/** 웹 화면에 [PGM] 버튼이 있음을 앱에 알림 → 앱이 화면 구석의 자체 버튼을 숨김 */
export function notifyPgmButton() {
  try {
    bridge?.pgmButtonShown?.();
  } catch {
    // 무시
  }
}

// ── 인터컴 (안드로이드 앱의 네이티브 오디오, v0.1.6 앱부터) ──
export interface AppIntercomState {
  /** 켜짐 (서비스 실행 중) */
  on: boolean;
  /** 서버에 참여함 */
  joined: boolean;
  /** 서버가 준 내 참여자 번호 */
  id: number | null;
  /** 서버 응답이 최근에 옴 */
  connected: boolean;
  talk: 'off' | 'hold' | 'latch';
  /** 지금 보내는 중 */
  sending: boolean;
  /** 소리 경로: bt 블루투스 · wired 유선 · usb · speaker 스피커(허용 시) · none 이어폰 없음(소리 끔) */
  route: 'bt' | 'wired' | 'usb' | 'speaker' | 'none' | 'starting';
  routeName: string | null;
  speakerAllowed: boolean;
  /** 듣고 있는 사람 (참여자 id) */
  hearing: number[];
  hearingPrivate: boolean;
  levelDb: number;
  delayMs: number;
  rttMs: number | null;
  /** 마이크 권한: granted · denied · asking */
  permission: 'granted' | 'denied' | 'asking';
  error: string | null;
}

export function canIntercom(): boolean {
  try {
    return bridge?.hasIntercom?.() === true;
  } catch {
    return false;
  }
}

export function appIntercomState(): AppIntercomState | null {
  try {
    const raw = bridge?.intercomState?.();
    return raw ? (JSON.parse(raw) as AppIntercomState) : null;
  } catch {
    return null;
  }
}

export function appIntercomStart(): string {
  try {
    return bridge?.intercomStart?.() ?? 'error:앱이 인터컴을 지원하지 않습니다';
  } catch (err) {
    return `error:${(err as Error)?.message ?? err}`;
  }
}

export function appIntercomStop() {
  try {
    bridge?.intercomStop?.();
  } catch {
    // 무시
  }
}

export function appIntercomTalk(mode: 'off' | 'hold' | 'latch', target = 0) {
  try {
    bridge?.intercomTalk?.(mode, target);
  } catch {
    // 무시
  }
}

export function appIntercomSpeaker(on: boolean) {
  try {
    bridge?.intercomSpeaker?.(on);
  } catch {
    // 무시
  }
}

// ── 앱 자체 업데이트 (v0.1.7 앱부터) ──
export interface AppUpdateState {
  /** idle · permission(설치 허용 설정 화면) · downloading · installing · confirm(시스템 확인 창) · error */
  phase: 'idle' | 'permission' | 'downloading' | 'installing' | 'confirm' | 'error';
  received: number;
  total: number;
  error: string | null;
  target: string | null;
}

/** 이 앱이 스스로 업데이트할 수 있는가 (v0.1.7 앱부터) */
export function canAppUpdate(): boolean {
  try {
    return bridge?.hasAppUpdate?.() === true;
  } catch {
    return false;
  }
}

const parseUpdate = (raw: string | undefined): AppUpdateState | null => {
  try {
    return raw ? (JSON.parse(raw) as AppUpdateState) : null;
  } catch {
    return null;
  }
};

export function appUpdateStart(version: string): AppUpdateState | null {
  try {
    return parseUpdate(bridge?.appUpdateStart?.(version));
  } catch (err) {
    return { phase: 'error', received: 0, total: 0, error: String((err as Error)?.message ?? err), target: version };
  }
}

export function appUpdateState(): AppUpdateState | null {
  try {
    return parseUpdate(bridge?.appUpdateState?.());
  } catch {
    return null;
  }
}
