// 캠큐 PC 자동 업데이트 화면
//  - UpdateBanner: 상단바 아래 한 줄 알림 (새 버전 · 받는 중 · 권한 확인 · 설치 중 · 결과). 행사 진행 중에는 숨김
//  - UpdateSection: 홈 화면 "프로그램 업데이트" (지금 버전 · 마지막 확인 · [지금 확인])
import { useState } from 'react';
import type { UpdateStatus } from '@shared/update';
import { APP_VERSION } from '@shared/version';
import { checkUpdate, formatMB, installUpdate, updateBusy, useUpdate, waitingForRestart } from '../lib/update';

const LATER_KEY = 'camcue.update.later';
const SEEN_RESULT_KEY = 'camcue.update.seenResult';

const local = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      // 무시
    }
  },
};

function confirmInstall(s: UpdateStatus): boolean {
  return confirm(
    `캠큐를 v${s.latest?.version} 로 업데이트합니다.\n\n` +
      '· 설치하는 동안 캠큐가 잠시 꺼졌다가 새 버전으로 다시 켜집니다. 카메라맨 폰은 저절로 다시 연결됩니다.\n' +
      '· Windows 권한 확인 창이 뜨면 "예"를 누르세요.\n' +
      '· 저장하지 않은 편집 내용이 있으면 먼저 저장하세요.\n\n계속할까요?',
  );
}

/** [업데이트] / [내려받기] / 안내 — 상태에 맞는 동작 하나 */
function UpdateAction({ s }: { s: UpdateStatus }) {
  if (!s.latest) return null;
  if (s.canInstall) {
    return (
      <button className="primary" onClick={() => confirmInstall(s) && void installUpdate()}>
        업데이트
      </button>
    );
  }
  if (s.mode === 'portable') {
    return (
      <a className="button-link" href={s.latest.url} target="_blank" rel="noreferrer">
        내려받기
      </a>
    );
  }
  if (s.mode === 'installed' && !s.local) return <span className="muted">캠큐 PC 에서 업데이트할 수 있습니다</span>;
  if (s.busy) return <span className="muted">🔒 {s.busy}</span>;
  return null;
}

function Notes({ s }: { s: UpdateStatus }) {
  const [open, setOpen] = useState(false);
  if (!s.latest?.notes) return null;
  return (
    <>
      <button className="link-button" onClick={() => setOpen((o) => !o)}>
        변경 내용 {open ? '▴' : '▾'}
      </button>
      {open && <pre className="update-notes">{s.latest.notes}</pre>}
    </>
  );
}

export function UpdateBanner() {
  const { status: s, offline, error } = useUpdate();
  const [later, setLater] = useState(() => local.get(LATER_KEY));
  const [seenResult, setSeenResult] = useState(() => local.get(SEEN_RESULT_KEY));
  if (!s) return null;

  // 이 탭에서 시작한 설치로 서버가 꺼진 동안
  if (offline && (s.phase === 'stopping' || waitingForRestart())) {
    return <div className="update-banner busy">🔄 업데이트 설치 중 — 캠큐가 다시 켜지면 저절로 연결됩니다…</div>;
  }
  // 서버는 새 버전인데 이 화면은 예전 것
  if (s.current !== APP_VERSION) {
    return (
      <div className="update-banner ok">
        캠큐가 v{s.current} 로 바뀌었습니다 (이 화면은 v{APP_VERSION}).
        <button className="primary" onClick={() => location.reload()}>
          새로고침
        </button>
      </div>
    );
  }
  if (s.phase === 'downloading') {
    const p = s.progress;
    const pct = p && p.total > 0 ? Math.min(100, Math.floor((p.received / p.total) * 100)) : null;
    return (
      <div className="update-banner busy">
        ⬇ v{s.latest?.version} 설치 파일 받는 중… {pct !== null ? `${pct}% (${formatMB(p!.received)} / ${formatMB(p!.total)})` : ''}
      </div>
    );
  }
  if (s.phase === 'launching') return <div className="update-banner busy">🛡 {s.message}</div>;
  if (s.phase === 'stopping') return <div className="update-banner busy">🔄 {s.message}</div>;
  if (s.phase === 'error') {
    return (
      <div className="update-banner bad">
        ⚠️ {s.message}
        {s.canInstall && <button onClick={() => void installUpdate()}>다시 시도</button>}
        {s.latest && (
          <a href={s.latest.url} target="_blank" rel="noreferrer">
            릴리스 페이지
          </a>
        )}
      </div>
    );
  }
  const resultKey = s.lastResult ? String(s.lastResult.at) : null;
  if (s.lastResult && resultKey !== seenResult) {
    const close = () => {
      local.set(SEEN_RESULT_KEY, resultKey!);
      setSeenResult(resultKey);
    };
    return (
      <div className={`update-banner ${s.lastResult.ok ? 'ok' : 'bad'}`}>
        {s.lastResult.ok ? '✅' : '⚠️'} {s.lastResult.message}
        <button onClick={close}>닫기</button>
      </div>
    );
  }
  // 행사 진행 중에는 새 버전 알림을 띄우지 않음 (홈 화면에서는 보임)
  if (s.latest && !s.busy && later !== s.latest.version) {
    const v = s.latest.version;
    return (
      <div className="update-banner">
        <span>
          🆕 새 버전 <b>v{v}</b> (지금 v{s.current})
        </span>
        <Notes s={s} />
        <UpdateAction s={s} />
        <button
          className="link-button"
          onClick={() => {
            local.set(LATER_KEY, v);
            setLater(v);
          }}
        >
          나중에
        </button>
        {error && <span className="update-error">{error}</span>}
      </div>
    );
  }
  return null;
}

const MODE_LABEL: Record<UpdateStatus['mode'], string> = {
  installed: '설치판 — 새 버전이 나오면 [업데이트] 한 번으로 설치',
  portable: '포터블 — 새 버전 알림만 (릴리스 페이지에서 새 ZIP 을 받아 풀어 쓰세요)',
  dev: '소스 실행 — 자동 업데이트 없음',
};

export function UpdateSection() {
  const { status: s, error, offline } = useUpdate();
  const checking = !!s?.checking;
  return (
    <section>
      <div className="row" style={{ marginBottom: 8 }}>
        <h2 style={{ margin: 0 }}>🔄 프로그램 업데이트</h2>
        <div className="spacer" />
        <button onClick={() => void checkUpdate()} disabled={!s?.enabled || checking || updateBusy(s)}>
          {checking ? '확인 중…' : '지금 확인'}
        </button>
      </div>
      <p style={{ margin: '0 0 6px' }}>
        지금 버전 <b>v{s?.current ?? APP_VERSION}</b>
        {s && <span className="muted"> · {MODE_LABEL[s.mode]}</span>}
      </p>
      {offline && !s && <p className="muted">캠큐 서버에 연결되지 않았습니다.</p>}
      {s && (
        <>
          <p className="muted" style={{ margin: '0 0 6px', fontSize: 13 }}>
            {!s.enabled
              ? s.mode === 'dev'
                ? '새 버전 확인 안 함 (소스 실행)'
                : '새 버전 확인 꺼짐 (config.env 의 CAMCUE_UPDATE_CHECK=0)'
              : `마지막 확인: ${s.checkedAt ? new Date(s.checkedAt).toLocaleString() : '아직 안 함'} — 6시간마다 GitHub 에서 확인 (인터넷 필요)`}
          </p>
          {s.checkError && <p className="update-error">확인 실패: {s.checkError}</p>}
          {error && <p className="update-error">{error}</p>}
          {s.latest ? (
            <div className="update-offer">
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <span>
                  🆕 새 버전 <b>v{s.latest.version}</b>
                  {s.latest.size > 0 && <span className="muted"> · 설치 파일 {formatMB(s.latest.size)}</span>}
                </span>
                <UpdateAction s={s} />
                <a href={s.latest.url} target="_blank" rel="noreferrer">
                  릴리스 페이지
                </a>
              </div>
              {s.phase === 'idle' && s.message && <p className="muted">{s.message}</p>}
              {s.latest.notes && <pre className="update-notes">{s.latest.notes}</pre>}
            </div>
          ) : (
            s.enabled && s.checkedAt && !s.checkError && <p>✅ 최신 버전입니다.</p>
          )}
          <p className="muted" style={{ margin: '8px 0 0', fontSize: 13 }}>
            카메라맨 폰 앱은 캠큐 PC 를 업데이트한 뒤 앱 큐 화면에 뜨는 [앱 업데이트]로 설치합니다 (0.1.7 이후 앱).
          </p>
        </>
      )}
      {s && (s.history?.length ?? 0) > 0 && (
        <details className="update-history">
          <summary>업데이트 기록 ({s.history.length})</summary>
          <ul>
            {s.history.map((h) => (
              <li key={`${h.at}-${h.to}`} className={h.ok ? '' : 'bad'}>
                <span className="mono">{new Date(h.at).toLocaleString()}</span> — {h.ok ? '✅' : '⚠'} v{h.from} → v{h.to}
                {!h.ok && <div className="muted">{h.message}</div>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
