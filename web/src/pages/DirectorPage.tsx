import { useEffect, useRef, useState } from 'react';
import {
  cueAt,
  cueDurationMs,
  cueElapsedMs,
  currentAct,
  currentCue,
  goTarget,
  isAutoTransition,
  isStandby,
  upcoming,
  type UpcomingCue,
} from '@shared/engine';
import { parseNote } from '@shared/note';
import type { ConnectedClient, ShowSnapshot } from '@shared/protocol';
import type { Act, Cue, Service } from '@shared/types';
import { AtemBadge, CamClients, ConnectionBadge, TimecodeBadge, camCounts } from '../components/StatusBadges';
import { IntercomPcPanel } from '../components/Intercom';
import { TopBar } from '../components/TopBar';
import { api } from '../lib/api';
import { MODE_LABEL, SHOT_LABEL, cameraColor, formatClock } from '../lib/format';
import { askPin } from '../lib/pin';
import { useShow, useTicker } from '../lib/useShow';

/** 명령 실패 알림을 이 시간(ms) 동안 크게 보여 준다 */
const ALERT_MS = 15_000;

/** 글자를 입력하지 않는 입력칸: 마우스로 만진 뒤 포커스가 남아 있어도 단축키(GO 등)는 동작해야 한다 */
const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'color', 'file']);

/** 글자 입력 중일 때는 단축키 무시 (체크박스·슬라이더에 포커스가 있을 때는 무시하지 않음) */
const isTyping = (el: EventTarget | null) =>
  el instanceof HTMLElement &&
  (el.isContentEditable ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    (el instanceof HTMLInputElement && !NON_TEXT_INPUTS.has(el.type)));

export function DirectorPage() {
  const [reconnectKey, setReconnectKey] = useState(0);
  const show = useShow('director', undefined, reconnectKey);
  const { service, snapshot } = show;
  /** 켜면 BACK·JUMP 가 컷 없이 큐 위치만 옮긴다 (위치 맞추기용) */
  const [cueOnly, setCueOnly] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  useTicker(100);

  const canControl = show.connected && show.access?.canControl !== false;
  const command: typeof show.command = (cmd) => {
    if (!show.connected) {
      setHint('서버 연결이 끊겨 명령을 보내지 못했습니다');
      return false;
    }
    if (show.access?.canControl === false) {
      setHint(show.access.reason ?? '이 기기에서는 제어할 수 없습니다');
      return false;
    }
    return show.command(cmd);
  };
  const commandRef = useRef(command);
  commandRef.current = command;
  const cueOnlyRef = useRef(cueOnly);
  cueOnlyRef.current = cueOnly;

  useEffect(() => {
    if (!hint) return;
    const t = setTimeout(() => setHint(null), 4000);
    return () => clearTimeout(t);
  }, [hint]);

  // 단축키: Space=GO, Shift+Backspace=BACK (실수 방지), H=HOLD
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      const run = commandRef.current;
      if (e.code === 'Space') {
        e.preventDefault();
        run({ command: 'GO' });
      } else if (e.code === 'Backspace') {
        e.preventDefault();
        if (e.shiftKey) run({ command: 'BACK', silent: cueOnlyRef.current });
        else setHint('BACK 은 Shift + Backspace 입니다 (실수로 이전 카메라로 컷되지 않도록)');
      } else if (e.code === 'KeyH') {
        e.preventDefault();
        run({ command: 'HOLD' });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const now = show.serverNow();
  const state = snapshot?.state;
  const enterPin = () => {
    if (askPin(show.access?.reason ?? '제어 PIN')) setReconnectKey((k) => k + 1);
  };

  return (
    <div className="director">
      <TopBar>
        {/* 좁은 화면에서는 끝부터 말줄임 → 행사 이름이 먼저 보이게 이름 · 날짜 순 */}
        <span className="muted topbar-title" title={service ? `${service.title} · ${service.date ?? ''}` : undefined}>
          {service ? [service.title, service.date].filter(Boolean).join(' · ') : '로드된 행사 없음'}
        </span>
        <TimecodeBadge snapshot={snapshot} />
        <AtemBadge snapshot={snapshot} />
        <CamClients clients={show.clients} expected={expectedCameras(service, snapshot)} />
        <ConnectionBadge connected={show.connected} />
      </TopBar>

      <main className="director-main">
        {!show.connected && <div className="director-alert">⚠️ 서버 연결 끊김 — 지금 누르는 GO 는 전달되지 않습니다. 다시 연결하는 중…</div>}
        {show.connected && show.access?.canControl === false && (
          <div className="director-alert">
            🔒 {show.access.reason}{' '}
            <button className="primary" onClick={enterPin}>
              PIN 입력
            </button>
          </div>
        )}
        {hint && <div className="director-hint">{hint}</div>}
        {!service || !state ? (
          <p className="muted">
            로드된 행사가 없습니다. <a href="/">홈</a>에서 행사를 “라이브로 열기” 하세요.
          </p>
        ) : (
          <LivePanel
            service={service}
            snapshot={snapshot!}
            now={now}
            onCommand={command}
            canControl={canControl}
            cueOnly={cueOnly}
            onCueOnly={setCueOnly}
            clients={show.clients}
          />
        )}
      </main>

      <aside className="director-side">
        <IntercomPcPanel status={show.intercom} compact />
        {service && state && (
          <RunSheet
            service={service}
            snapshot={snapshot!}
            cueOnly={cueOnly}
            onJump={(actIndex, cueIndex, silent) => command({ command: 'JUMP', actIndex, cueIndex, silent })}
          />
        )}
      </aside>
    </div>
  );
}

/** 접속해 있어야 할 카메라: 스위처로 컷할 수 있는 카메라, 모르면 이 행사에 나오는 카메라 */
function expectedCameras(service: Service | null, snapshot: ShowSnapshot | null): number[] {
  const caps = snapshot?.switcherCaps?.cameras;
  if (caps && caps.length) return caps;
  const used = new Set(service?.acts.flatMap((a) => a.cues.map((c) => c.camera)) ?? []);
  return [...used].sort((a, b) => a - b);
}

function LivePanel({
  service,
  snapshot,
  now,
  onCommand,
  canControl,
  cueOnly,
  onCueOnly,
  clients,
}: {
  service: Service;
  snapshot: ShowSnapshot;
  now: number;
  onCommand: ReturnType<typeof useShow>['command'];
  canControl: boolean;
  cueOnly: boolean;
  onCueOnly: (v: boolean) => void;
  clients: ConnectedClient[];
}) {
  const { state, tally } = snapshot;
  const onAir = tally.onAir ?? (tally.program === null ? [] : [tally.program]);
  // GO 직후에는 실제 탈리가 스위처를 거쳐 조금 늦게 들어오므로, 큐와 다름 경고는 잠시 뒤부터
  const settled = !state.lastTransition || now - state.lastTransition.at > 1500;
  const switcherDown = snapshot.atem.mode !== 'disabled' && !snapshot.atem.connected;
  /** 단순 탈리: 캠큐가 컷을 보내지 않고 실제 탈리만 보여 주는 운영 */
  const noCut = !!snapshot.atem.tallyOnly || (snapshot.atem.mode === 'disabled' && tally.source === 'gpi');
  const act = currentAct(service, state);
  const cue = currentCue(service, state);
  const next = upcoming(service, state, now, 1)[0] ?? null;
  const standby = isStandby(state);

  const duration = act && cue ? cueDurationMs(act, state.cueIndex) : null;
  const elapsed = cueElapsedMs(state, now);
  const remaining = duration != null ? duration - elapsed : null;
  const autoNext = !standby && isAutoTransition(service, { actIndex: state.actIndex, cueIndex: state.cueIndex });
  const nextAct = next ? service.acts[next.actIndex] : null;
  // GO 를 누르면 실제로 갈 큐 (SECTION 자동 구간에서는 다음 섹션 첫 큐로 건너뜀)
  const target = goTarget(service, state);
  const targetCue = cueAt(service, target);
  const skipsAhead = !!target && !!next && (target.actIndex !== next.actIndex || target.cueIndex !== next.cueIndex);
  // 최근 명령 실패·미전송
  const log = snapshot.commandLog ?? [];
  const recentProblem = [...log].reverse().find((e) => e.result !== 'ok' && now - e.at < ALERT_MS);
  // 카메라맨 화면 접속 상태: 같은 번호 2대 이상 / 접속 안 한 카메라
  const counts = camCounts(clients);
  const expected = expectedCameras(service, snapshot);
  const dupCams = [...counts.entries()].filter(([, n]) => n > 1).map(([c, n]) => `CAM ${c} ×${n}`);
  const missingCams = expected.filter((c) => !counts.has(c)).map((c) => `CAM ${c}`);

  return (
    <>
      <Readiness service={service} snapshot={snapshot} clients={clients} expected={expected} />
      <label className={`rehearsal-toggle ${snapshot.rehearsal ? 'on' : ''}`}>
        <input
          type="checkbox"
          checked={!!snapshot.rehearsal}
          disabled={!canControl}
          onChange={(e) => onCommand({ command: 'REHEARSAL', on: e.target.checked })}
        />
        <span>
          <b>리허설 모드</b> — 큐는 진행하지만 스위처에는 컷을 <b>보내지 않습니다</b> (예배 전 송출 중 연습). 카메라맨 폰에 "리허설" 표시,
          GO 사이 실제 걸린 시간이 기록돼 에디터에서 MANUAL 큐 길이로 채울 수 있습니다
        </span>
      </label>
      <div className={`cue-card live ${state.held ? 'held' : ''} ${snapshot.rehearsal ? 'rehearsal' : ''}`}>
        <div className="label">
          {standby ? 'STANDBY' : snapshot.rehearsal ? 'REHEARSAL' : 'ON AIR'} {state.held && <span style={{ color: 'var(--hold)' }}>· HOLD</span>}
        </div>
        {cue && act ? (
          <>
            <CueHeadline cue={cue} />
            <div className="meta">
              <span className="badge">{act.title}</span>
              <span className="badge">{MODE_LABEL[act.mode]}</span>
              {act.mode === 'SECTION' && act.bpm && <span className="badge mono">{act.bpm} BPM</span>}
              {cue.section && <span className="badge">{cue.section}</span>}
              <span className="badge mono">{cue.atemAction}</span>
              <span className="badge muted">
                큐 {state.cueIndex + 1}/{act.cues.length}
              </span>
            </div>
            <div className="timer">
              <div className="big mono">{remaining != null ? formatClock(remaining) : formatClock(elapsed)}</div>
              <div className="muted">{remaining != null ? '남음' : '경과'}</div>
            </div>
            {duration != null && (
              <div className="progress">
                <div style={{ width: `${Math.min(100, (elapsed / duration) * 100)}%` }} />
              </div>
            )}
          </>
        ) : (
          <div className="note muted">GO(Space)를 누르면 첫 큐가 송출됩니다.</div>
        )}
      </div>

      <div className="cue-card next">
        <div className="label">
          NEXT {next && <NextEta next={next} auto={autoNext} />}
          {next && nextAct && next.actIndex !== state.actIndex && <> · 다음 순서: {nextAct.title}</>}
        </div>
        {skipsAhead && targetCue && (
          <div className="go-skip">
            ⏭ 지금 GO 를 누르면 자동 진행을 건너뛰고 <b>{targetCue.section ?? '다음 섹션'}</b> 첫 큐(CAM {targetCue.camera})로 갑니다
          </div>
        )}
        {next ? (
          <>
            <CueHeadline cue={next.cue} />
            {next.cue.section && <span className="badge">{next.cue.section}</span>}
          </>
        ) : (
          <div className="note muted">마지막 큐입니다.</div>
        )}
      </div>

      {/* 마우스 클릭으로 버튼이 포커스를 가지면 Space 가 버튼 클릭까지 일으켜 GO 가 두 번 나가므로 포커스 방지 */}
      {recentProblem && (
        <div className={`director-alert ${recentProblem.result === 'partial' ? 'partial' : ''}`}>
          ⚠️ {PROBLEM_TITLE[recentProblem.result]}: {recentProblem.label}
          {recentProblem.error ? ` — ${recentProblem.error}` : ''}
          {recentProblem.result !== 'partial' && ' · 큐는 넘어갔지만 송출은 바뀌지 않았을 수 있습니다'}
        </div>
      )}

      <div className="transport" onMouseDown={(e) => e.preventDefault()}>
        <button onClick={() => onCommand({ command: 'BACK', silent: cueOnly })} disabled={!canControl}>
          ◀ BACK{cueOnly ? ' (큐만)' : ''} <kbd>Shift+⌫</kbd>
        </button>
        <button className={`hold ${state.held ? 'active' : ''}`} onClick={() => onCommand({ command: 'HOLD' })} disabled={!canControl}>
          {state.held ? '▶ RESUME' : '❚❚ HOLD'} <kbd>H</kbd>
        </button>
        <button className="go" onClick={() => onCommand({ command: 'GO' })} disabled={!targetCue || !canControl}>
          GO ▶{targetCue && <span className="go-target"> CAM {targetCue.camera}{targetCue.section ? ` · ${targetCue.section}` : ''}</span>}{' '}
          <kbd style={{ color: '#d1fae5' }}>Space</kbd>
        </button>
      </div>
      <label className={`cue-only ${cueOnly ? 'on' : ''}`}>
        <input type="checkbox" checked={cueOnly} onChange={(e) => onCueOnly(e.target.checked)} />
        <span>
          <b>큐만 이동 (컷 없음)</b> — BACK·JUMP 가 스위처를 건드리지 않고 큐 위치만 맞춥니다. 패널이 앞서 나갔거나 위치를 되돌릴 때 사용
          {' '}(<kbd>Shift</kbd>+더블클릭도 컷 없이 이동)
        </span>
      </label>

      <div>
        <div className="row muted" style={{ marginBottom: 6, fontSize: 12 }}>
          탈리 (
          {snapshot.rehearsal
            ? '리허설 — 큐 기준, 실제 송출은 카메라 탈리 램프'
            : tally.source === 'gpi'
            ? 'GPI 실제 신호'
            : tally.source === 'atem'
              ? '스위처 상태'
              : tally.source === 'command'
                ? '캠큐가 보낸 컷 기준 — 패널 수동 컷은 반영 안 됨'
                : '큐 진행 추정'}
          ) <span className="spacer" />
          <button
            className="danger"
            disabled={!canControl}
            onClick={() => confirm('진행을 STANDBY 로 초기화할까요?') && onCommand({ command: 'RESET' })}
          >
            RESET
          </button>
        </div>
        {switcherDown && (
          <div className="switcher-down">
            ⚠️ 스위처 연결 끊김 — GO 를 눌러도 컷이 나가지 않고 큐만 넘어갑니다. 카메라맨 폰 탈리는 큐 기준 추정입니다.
          </div>
        )}
        {noCut && <div className="cam-warn">ℹ️ 단순 탈리 — GO 를 눌러도 컷이 나가지 않습니다. 컷은 스위처에서 직접, 폰에는 실제 송출만 표시됩니다.</div>}
        {!noCut && settled && tally.source === 'gpi' && state.programCamera !== null && !onAir.includes(state.programCamera) && (
          <div className="tally-mismatch">
            ⚠️ 실제 송출 {onAir.length ? onAir.map((n) => `CAM ${n}`).join(' + ') : '없음'} — 큐는 CAM {state.programCamera}
          </div>
        )}
        {(dupCams.length > 0 || missingCams.length > 0) && (
          <div className="cam-warn">
            📱 {dupCams.length > 0 && <>같은 번호 화면 여러 대: <b>{dupCams.join(', ')}</b> — 번호를 잘못 고른 폰이 있는지 확인. </>}
            {missingCams.length > 0 && <>접속 안 함: {missingCams.join(', ')}</>}
          </div>
        )}
        {!snapshot.rehearsal && (tally.source === 'gpi' || tally.source === 'atem') && onAir.length === 0 && (
          <div className="cam-warn">
            📺 현재 송출 : {tally.onAirLabels?.length ? tally.onAirLabels.join(' + ') : '카메라 외 소스 (PPT · 천장 등)'} — 유인 카메라는 모두 대기
          </div>
        )}
        <div className="tally-grid">
          {Array.from({ length: 8 }, (_, i) => i + 1).map((n) => (
            <div key={n} className={onAir.includes(n) ? 'pgm' : tally.preview === n ? 'pvw' : ''}>
              <span style={{ color: cameraColor(n) }}>CAM {n}</span>
              <small>{onAir.includes(n) ? 'PGM' : tally.preview === n ? 'PVW' : ' '}</small>
            </div>
          ))}
        </div>
        {log.length > 0 && <CommandLog log={log} now={now} />}
        <RunLogs />
      </div>
    </>
  );
}

/** 예배 전 점검: 모두 ✓ 면 초록 */
function Readiness({
  service,
  snapshot,
  clients,
  expected,
}: {
  service: Service;
  snapshot: ShowSnapshot;
  clients: ConnectedClient[];
  expected: number[];
}) {
  const atem = snapshot.atem;
  const counts = camCounts(clients);
  const items: Array<{ ok: boolean; warn?: boolean; text: string }> = [
    { ok: service.acts.some((a) => a.cues.length > 0), text: `행사: ${service.title}` },
    {
      ok: atem.mode === 'disabled' || atem.connected,
      warn: atem.mode === 'disabled' && snapshot.tally.source !== 'gpi',
      text:
        atem.mode === 'disabled'
          ? snapshot.tally.source === 'gpi'
            ? '스위처: 컷 제어 안 함 · 단순 탈리'
            : '스위처: 사용 안 함 (큐만 진행)'
          : atem.connected
            ? `스위처 연결 (${atem.mode.toUpperCase()}${atem.tallyOnly ? ' · 탈리만, 컷 안 보냄' : ''})`
            : '스위처 연결 안 됨',
    },
    {
      ok: snapshot.tally.source === 'gpi' || snapshot.tally.source === 'atem',
      warn: true,
      text:
        snapshot.tally.source === 'gpi' || snapshot.tally.source === 'atem'
          ? '탈리: 실측'
          : snapshot.tally.source === 'command'
            ? '탈리: 명령 기준 (패널 수동 컷 미반영)'
            : '탈리: 큐 기준 추정',
    },
    {
      ok: expected.length > 0 && expected.every((c) => counts.get(c) === 1),
      text:
        expected.length === 0
          ? '카메라맨 폰: (카메라 없음)'
          : `카메라맨 폰 ${expected.filter((c) => counts.has(c)).length}/${expected.length}` +
            ([...counts.values()].some((n) => n > 1) ? ' · 같은 번호 중복' : ''),
    },
    { ok: !snapshot.rehearsal, warn: true, text: snapshot.rehearsal ? '리허설 모드 켜짐 — 본 예배 전에 끄세요' : '리허설 모드 꺼짐' },
  ];
  const allOk = items.every((i) => i.ok);
  const [open, setOpen] = useState(true);
  return (
    <div className={`readiness ${allOk ? 'ok' : ''}`}>
      <button className="readiness-head" onClick={() => setOpen(!open)}>
        {allOk ? '✅ 준비 완료' : '⚠️ 준비 상태 확인'} {open ? '▴' : '▾'}
      </button>
      {open && (
        <div className="readiness-items">
          {items.map((i) => (
            <span key={i.text} className={i.ok ? 'ok' : i.warn ? 'warn' : 'bad'}>
              {i.ok ? '✓' : i.warn ? '!' : '✕'} {i.text}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** 진행 기록(CSV) 내려받기 */
function RunLogs() {
  const [logs, setLogs] = useState<Array<{ name: string; size: number }> | null>(null);
  const load = () => api.logs().then(setLogs).catch(() => setLogs([]));
  return (
    <details className="cmd-log" onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && load()}>
      <summary>진행 기록 내려받기 (날짜별 CSV — 예배 후 피드백용)</summary>
      {logs === null && <div className="muted">불러오는 중…</div>}
      {logs?.length === 0 && <div className="muted">아직 기록이 없습니다</div>}
      {logs?.slice(0, 10).map((l) => (
        <div key={l.name}>
          <a href={`/api/logs/${l.name}`} download>
            {l.name}
          </a>{' '}
          <span className="muted">{Math.ceil(l.size / 1024)}KB</span>
        </div>
      ))}
    </details>
  );
}

const PROBLEM_TITLE = { ok: '', failed: '컷 실패', skipped: '컷 못 보냄', partial: '일부만 실행' } as const;

function CommandLog({ log, now }: { log: ShowSnapshot['commandLog']; now: number }) {
  const mark = { ok: '✓', failed: '✕', skipped: '–', partial: '△' } as const;
  return (
    <details className="cmd-log">
      <summary>스위처 명령 기록 (최근 {log.length})</summary>
      {[...log].reverse().map((e) => (
        <div key={e.id} className={`cmd-log-row ${e.result}`}>
          <span className="mono">{formatClock(now - e.at)} 전</span> <b>{mark[e.result]}</b> {e.label}
          {e.error && <span className="muted"> — {e.error}</span>}
        </div>
      ))}
    </details>
  );
}

function CueHeadline({ cue }: { cue: Cue }) {
  return (
    <>
      <div className="headline">
        <span className="cam" style={{ color: cameraColor(cue.camera) }}>
          CAM {cue.camera}
        </span>
        <span className="shot">{cue.shotSize}</span>
        <span className="muted">{SHOT_LABEL[cue.shotSize]}</span>
      </div>
      {cue.note && <NoteText note={cue.note} className="note" />}
    </>
  );
}

function NextEta({ next, auto }: { next: UpcomingCue; auto: boolean }) {
  if (auto && next.etaMs != null) return <span className="mono"> · 자동 전환 {formatClock(next.etaMs)}</span>;
  return <span> · 수동 GO 대기</span>;
}

function RunSheet({
  service,
  snapshot,
  cueOnly,
  onJump,
}: {
  service: Service;
  snapshot: ShowSnapshot;
  cueOnly: boolean;
  onJump: (actIndex: number, cueIndex: number, silent: boolean) => void;
}) {
  const { state } = snapshot;
  const liveRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    liveRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [state.actIndex, state.cueIndex]);

  const order = (a: number, c: number) => a * 10_000 + c;
  const cur = order(state.actIndex, state.cueIndex);

  return (
    <div className="runsheet">
      <div className="muted" style={{ padding: '8px 12px', fontSize: 12 }}>
        큐를 <b>더블클릭</b>하면 그 큐로 이동(JUMP){cueOnly ? ' — 큐만 이동(컷 없음) 켜짐' : ' + 컷'} · <kbd>Shift</kbd>+더블클릭 = 컷 없이
      </div>
      {service.acts.map((act: Act, a) => (
        <div key={act.id}>
          <div className={`act-header ${a === state.actIndex ? 'current' : ''}`}>
            <span>
              {a + 1}. {act.title}
            </span>
            <span className="muted" style={{ fontWeight: 400 }}>
              {MODE_LABEL[act.mode]}
              {act.mode === 'SECTION' && act.bpm ? ` · ${act.bpm}` : ''}
            </span>
          </div>
          {act.cues.map((cue, c) => {
            const o = order(a, c);
            const cls = o === cur ? 'live' : o < cur ? 'past' : '';
            return (
              <div
                key={cue.id}
                ref={o === cur ? liveRef : undefined}
                className={`cue-row ${cls}`}
                onDoubleClick={(e) => onJump(a, c, cueOnly || e.shiftKey)}
                title="더블클릭: 이 큐로 이동 (Shift+더블클릭: 컷 없이)"
              >
                <span className="muted mono">{c + 1}</span>
                <span className="cam-chip" style={{ background: cameraColor(cue.camera) }}>
                  {cue.camera}
                </span>
                <b>{cue.shotSize}</b>
                <span>
                  {cue.section && <span className="sec">[{cue.section}] </span>}
                  <NoteText note={cue.note} />
                </span>
              </div>
            );
          })}
          {act.cues.length === 0 && <div className="cue-row muted">(큐 없음)</div>}
        </div>
      ))}
    </div>
  );
}

/** 메모 (중요 표시 ! 는 ⚠ 노란 글씨로) */
function NoteText({ note, className }: { note: string; className?: string }) {
  const n = parseNote(note);
  if (!n.important) return <span className={className}>{n.text}</span>;
  return (
    <span className={className} style={{ color: '#facc15', fontWeight: 700 }}>
      ⚠ {n.text}
    </span>
  );
}
