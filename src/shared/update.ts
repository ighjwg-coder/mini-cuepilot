// 자동 업데이트 상태 (서버 ↔ PC 웹 화면) + 버전 비교 (폰 앱 업데이트 판단에도 사용)

/**
 * installed: 설치판(Windows, 제거 프로그램 있음) → [업데이트] 한 번으로 설치
 * portable: 포터블 ZIP · 리눅스 패키지 → 새 버전 알림 + 내려받기 링크만
 * dev: 소스 실행 (확인 안 함)
 */
export type UpdateMode = 'installed' | 'portable' | 'dev';

/**
 * idle: 대기 / downloading: 설치 파일 받는 중 / launching: 설치 프로그램 실행됨(Windows 권한 확인 대기)
 * stopping: 설치 프로그램이 서버 종료를 요청 → 곧 꺼졌다가 새 버전으로 다시 켜짐 / error: 실패
 */
export type UpdatePhase = 'idle' | 'downloading' | 'launching' | 'stopping' | 'error';

export interface UpdateRelease {
  version: string;
  name: string;
  /** GitHub 릴리스 페이지 */
  url: string;
  publishedAt: string | null;
  /** 변경 내용 (지금 버전 이후 릴리스 모두, 새 것부터. 일반 텍스트) */
  notes: string;
  /** 설치 파일 크기(바이트) */
  size: number;
}

/** 지난 업데이트 결과 (다시 시작한 뒤 한 번 보여 줌) */
export interface UpdateResult {
  ok: boolean;
  from: string;
  to: string;
  at: number;
  message: string;
}

export interface UpdateStatus {
  /** 지금 실행 중인 버전 */
  current: string;
  mode: UpdateMode;
  /** 새 버전 확인을 하는가 (CAMCUE_UPDATE_CHECK=0 이면 끔) */
  enabled: boolean;
  checking: boolean;
  checkedAt: number | null;
  /** 마지막 확인 실패 이유 (인터넷 없음 등). 성공하면 null */
  checkError: string | null;
  /** 지금보다 새 버전 (없으면 null) */
  latest: UpdateRelease | null;
  phase: UpdatePhase;
  progress: { received: number; total: number } | null;
  /** 진행 안내·오류 문구 */
  message: string | null;
  lastResult: UpdateResult | null;
  /** 지난 업데이트 기록 (새 것부터, 최대 20개. 0.1.8 부터 쌓임) */
  history: UpdateResult[];
  /** 지금 설치할 수 없는 이유 (행사 진행 중) */
  busy: string | null;
  /** 이 요청을 보낸 기기가 캠큐 PC 자신인가 */
  local: boolean;
  /** 이 기기에서 [업데이트] 를 누를 수 있는가 */
  canInstall: boolean;
}

/** "0.1.7" / "v0.1.7" → [0,1,7]. 형식이 다르면 null */
export function parseVersion(v: string | null | undefined): [number, number, number] | null {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec((v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** a > b → 1, a < b → -1, 같거나 비교 불가 → 0 */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}
