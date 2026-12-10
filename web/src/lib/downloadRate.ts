// 앱 업데이트 받기 속도·남은 시간 (폰 화면이 0.5초마다 읽는 받은 바이트로 계산)
//  - 앱(0.1.7·0.1.8 포함)은 받은 양·전체 크기만 알려 주므로 속도는 웹에서 계산 → 옛 앱에서도 표시됨
//  - 최근 WINDOW_MS 동안의 평균. 잠깐 멈췄다 몰려오는 무선 특성 때문에 순간값 대신 구간 평균

export interface RateSample {
  /** ms (performance.now 등) */
  t: number;
  received: number;
}

export const WINDOW_MS = 4000;
/** 이보다 짧은 구간은 값이 튀어 "계산 중" */
const MIN_SPAN_MS = 900;

/** 새 표본을 넣고 오래된 것은 버림 (받은 양이 줄면 = 다시 시작 → 처음부터) */
export function pushSample(samples: RateSample[], s: RateSample): RateSample[] {
  const last = samples[samples.length - 1];
  const base = last && s.received < last.received ? [] : samples;
  const next = [...base, s];
  // 창 밖 표본은 버리되, 창 시작점 계산용으로 바로 앞 하나는 남김
  let cut = 0;
  while (cut < next.length - 2 && next[cut + 1].t <= s.t - WINDOW_MS) cut++;
  return next.slice(cut);
}

/** 초당 바이트. 표본이 모자라면 null */
export function bytesPerSecond(samples: RateSample[]): number | null {
  if (samples.length < 2) return null;
  const a = samples[0];
  const b = samples[samples.length - 1];
  const span = b.t - a.t;
  if (span < MIN_SPAN_MS) return null;
  return Math.max(0, ((b.received - a.received) * 1000) / span);
}

export function formatRate(bps: number): string {
  if (bps >= 1048576) return `${(bps / 1048576).toFixed(1)} MB/s`;
  return `${Math.round(bps / 1024)} KB/s`;
}

/** 남은 초 → "약 8초" / "약 1분 20초". 속도 0 이거나 모르면 null */
export function remainingText(received: number, total: number, bps: number | null): string | null {
  if (!bps || bps <= 0 || total <= 0 || received >= total) return null;
  const sec = Math.ceil((total - received) / bps);
  if (sec > 3600) return '1시간 넘게';
  if (sec < 60) return `약 ${sec}초`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  // 1분 이상은 10초 단위로 (숫자가 너무 튀지 않게)
  const s10 = Math.round(s / 10) * 10;
  return s10 === 0 ? `약 ${m}분` : s10 === 60 ? `약 ${m + 1}분` : `약 ${m}분 ${s10}초`;
}
