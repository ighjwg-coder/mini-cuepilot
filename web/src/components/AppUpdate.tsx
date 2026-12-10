// 폰(큐 화면·방송실 인터컴)의 업데이트 처리
//  - 캠큐 PC 가 새 버전으로 바뀌었으면 화면(웹)을 한 번 새로고침해 새 화면을 받음 (행사 진행 중이면 끝난 뒤)
//  - 안드로이드 앱이 캠큐 PC 보다 옛 버전이면 아래쪽 알림: [설치] → 앱이 PC 에서 새 APK 를 받아 설치 (v0.1.7 앱부터)
//    그보다 예전 앱은 [설치] 기능이 없어 캠큐 PC 홈 화면 QR 로 한 번 새로 설치하도록 안내
import { useEffect, useRef, useState } from 'react';
import { compareVersions } from '@shared/update';
import { APP_VERSION } from '@shared/version';
import { bytesPerSecond, formatRate, pushSample, remainingText, type RateSample } from '../lib/downloadRate';
import { appUpdateStart, appUpdateState, appVersion, canAppUpdate, inApp, type AppUpdateState } from '../lib/appBridge';

type ServerInfo = { version: string; apk: boolean } | null;

const RELOADED_KEY = 'camcue.reloadedFor';
const LATER_KEY = 'camcue.appUpdate.later';

const store = (s: Storage | undefined) => ({
  get: (k: string) => {
    try {
      return s?.getItem(k) ?? null;
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      s?.setItem(k, v);
    } catch {
      // 저장소를 못 써도 동작
    }
  },
});
const session = store(globalThis.sessionStorage);
const local = store(globalThis.localStorage);

/** 캠큐 PC 가 다른 버전으로 다시 켜졌으면 (행사 중이 아닐 때) 화면을 한 번 새로고침 */
export function useReloadOnServerUpdate(server: ServerInfo, idle: boolean) {
  useEffect(() => {
    if (!server || !idle || server.version === APP_VERSION) return;
    // 같은 버전에 대해 한 번만 (새로고침해도 그대로면 되풀이하지 않음)
    if (session.get(RELOADED_KEY) === server.version) return;
    session.set(RELOADED_KEY, server.version);
    location.reload();
  }, [server, idle]);
}

const MB = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

/** 앱 업데이트 알림 (안드로이드 앱 안에서만). idle = 행사 진행 중이 아님 */
export function AppUpdateBar({ server, idle }: { server: ServerInfo; idle: boolean }) {
  const [later, setLater] = useState(() => local.get(LATER_KEY));
  const [st, setSt] = useState<AppUpdateState | null>(() => (canAppUpdate() ? appUpdateState() : null));
  const busy = st?.phase === 'downloading' || st?.phase === 'installing' || st?.phase === 'confirm' || st?.phase === 'permission';

  // 진행 중이면 0.5초마다 앱 상태 확인
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setSt(appUpdateState()), 500);
    return () => clearInterval(t);
  }, [busy]);

  // 받기 속도: 받은 양 변화로 계산 (0.1.7·0.1.8 앱도 받은 양은 알려 줌)
  const samples = useRef<RateSample[]>([]);
  useEffect(() => {
    if (st?.phase !== 'downloading') {
      samples.current = [];
      return;
    }
    samples.current = pushSample(samples.current, { t: performance.now(), received: st.received });
  }, [st]);

  // 설치 허용 설정에서 돌아오면 상태 다시 읽기
  useEffect(() => {
    const onVisible = () => document.visibilityState === 'visible' && canAppUpdate() && setSt(appUpdateState());
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  const mine = appVersion();
  if (!inApp || !server?.apk || !mine) return null;
  if (compareVersions(server.version, mine) <= 0) return null;
  // 진행 중인 설치는 행사 중이어도 끝까지 보여 줌. 새 알림은 행사 중·[나중에] 이면 숨김
  if (!busy && st?.phase !== 'error' && (!idle || later === server.version)) return null;

  const dismiss = () => {
    local.set(LATER_KEY, server.version);
    setLater(server.version);
    setSt(null);
  };

  if (!canAppUpdate()) {
    return (
      <div className="app-update" role="status">
        <span>
          📲 새 앱 <b>v{server.version}</b> (지금 v{mine}) — 이 앱은 자동 설치를 못 합니다. 캠큐 PC 홈 화면의 QR 로 한 번만 새로 설치하세요.
        </span>
        <div className="app-update-actions">
          <button onClick={dismiss}>나중에</button>
        </div>
      </div>
    );
  }

  const install = () => setSt(appUpdateStart(server.version));
  let body: React.ReactNode;
  let actions: React.ReactNode = null;
  switch (st?.phase) {
    case 'downloading': {
      const bps = bytesPerSecond(samples.current);
      const left = remainingText(st.received, st.total, bps);
      const amount = st.total > 0 ? `${Math.floor((st.received / st.total) * 100)}% (${MB(st.received)} / ${MB(st.total)})` : MB(st.received);
      body = (
        <>
          앱 받는 중… {amount}
          <span className="app-update-rate">
            {bps === null ? '속도 계산 중…' : `${formatRate(bps)}${left ? ` · 남은 시간 ${left}` : ''}`}
          </span>
        </>
      );
      break;
    }
    case 'installing':
      body = '설치 중 — 앱이 잠시 닫힙니다. "업데이트 완료" 알림을 누르거나 앱 아이콘으로 다시 여세요.';
      break;
    case 'confirm':
      body = '설치 확인 창에서 [업데이트]를 누르세요.';
      actions = <button onClick={install}>다시 설치</button>;
      break;
    case 'permission':
      body = '설정 화면에서 "이 출처 허용"을 켠 뒤 돌아와 [설치]를 다시 누르세요.';
      actions = (
        <>
          <button className="primary" onClick={install}>
            설치
          </button>
          <button onClick={dismiss}>나중에</button>
        </>
      );
      break;
    case 'error':
      body = <span className="app-update-err">⚠ {st.error ?? '설치하지 못했습니다'}</span>;
      actions = (
        <>
          <button className="primary" onClick={install}>
            다시 시도
          </button>
          <button onClick={dismiss}>닫기</button>
        </>
      );
      break;
    default:
      body = (
        <>
          📲 앱 업데이트 <b>v{server.version}</b> (지금 v{mine})
        </>
      );
      actions = (
        <>
          <button className="primary" onClick={install}>
            설치
          </button>
          <button onClick={dismiss}>나중에</button>
        </>
      );
  }
  return (
    <div className="app-update" role="status">
      <span>{body}</span>
      {actions && <div className="app-update-actions">{actions}</div>}
    </div>
  );
}
