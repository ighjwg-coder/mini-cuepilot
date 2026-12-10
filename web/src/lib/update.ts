// 캠큐 PC 자동 업데이트 상태 (/api/update) — 화면 여러 곳(상단 알림·홈)이 한 번의 확인을 같이 쓴다.
// 평소 1분마다, 받기·설치 중이거나 설치로 서버가 꺼진 동안은 1초마다 확인.
// 이 탭에서 [업데이트]를 눌렀고 서버가 새 버전으로 다시 켜지면 화면을 새로고침해 새 화면을 받는다.
import { useSyncExternalStore } from 'react';
import type { UpdateStatus } from '@shared/update';
import { APP_VERSION } from '@shared/version';
import { api } from './api';

export interface UpdateState {
  status: UpdateStatus | null;
  /** 마지막 확인에서 서버 응답이 없었음 */
  offline: boolean;
  /** 버튼 동작 오류 (예: 행사 진행 중 409) */
  error: string | null;
}

const INITIATED_KEY = 'camcue.update.initiated';
const FAST_MS = 1000;
const SLOW_MS = 60_000;

let state: UpdateState = { status: null, offline: false, error: null };
const subs = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let seq = 0;
let applied = 0;

function set(next: Partial<UpdateState>) {
  state = { ...state, ...next };
  subs.forEach((f) => f());
}

const session = {
  get: (k: string) => {
    try {
      return sessionStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string | null) => {
    try {
      if (v === null) sessionStorage.removeItem(k);
      else sessionStorage.setItem(k, v);
    } catch {
      // 저장소를 못 써도 동작 (자동 새로고침만 안 됨)
    }
  },
};

/** 받기·설치 중 (빠르게 확인) */
export function updateBusy(s: UpdateStatus | null): boolean {
  return !!s && (s.phase === 'downloading' || s.phase === 'launching' || s.phase === 'stopping');
}

/** 이 탭에서 시작한 업데이트가 끝나 서버가 새 버전이면 새로고침 */
function maybeReload(s: UpdateStatus) {
  const target = session.get(INITIATED_KEY);
  if (!target) return;
  if (s.current !== APP_VERSION && s.current === target) {
    session.set(INITIATED_KEY, null);
    location.reload();
  } else if (s.lastResult?.to === target || s.phase === 'error') {
    // 이번 업데이트가 실패로 끝남 → 더 기다리지 않음 (예전 업데이트 결과는 무시)
    session.set(INITIATED_KEY, null);
  }
}

async function poll() {
  const my = ++seq;
  clearTimeout(timer);
  try {
    const status = await api.update();
    if (my < applied) return;
    applied = my;
    set({ status, offline: false });
    maybeReload(status);
  } catch {
    if (my < applied) return;
    applied = my;
    set({ offline: true });
  } finally {
    if (my === seq && subs.size > 0) {
      const fast = updateBusy(state.status) || state.status?.checking || (state.offline && session.get(INITIATED_KEY) !== null);
      timer = setTimeout(poll, fast ? FAST_MS : SLOW_MS);
    }
  }
}

function subscribe(cb: () => void) {
  subs.add(cb);
  if (subs.size === 1) void poll();
  return () => {
    subs.delete(cb);
    if (subs.size === 0) clearTimeout(timer);
  };
}

export function useUpdate(): UpdateState {
  return useSyncExternalStore(subscribe, () => state);
}

export async function checkUpdate() {
  set({ error: null });
  try {
    set({ status: await api.checkUpdate(), offline: false });
  } catch (e) {
    set({ error: (e as Error).message });
  }
}

export async function installUpdate() {
  const target = state.status?.latest?.version ?? null;
  set({ error: null });
  session.set(INITIATED_KEY, target);
  try {
    set({ status: await api.installUpdate(), offline: false });
  } catch (e) {
    session.set(INITIATED_KEY, null);
    set({ error: (e as Error).message });
  }
  void poll();
}

/** 이 탭에서 업데이트를 시작해 서버가 다시 켜지기를 기다리는 중 */
export function waitingForRestart(): boolean {
  return session.get(INITIATED_KEY) !== null;
}

export const formatMB = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;
