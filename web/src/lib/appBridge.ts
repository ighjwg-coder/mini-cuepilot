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
