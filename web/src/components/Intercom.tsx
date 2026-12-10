// 인터컴 화면 조각
//  - 말하기 버튼: 자동(짧게 탭 = 켜 둠 · 길게 누르면 누르는 동안만) / 누르는 동안만 / 탭으로 켜고 끄기
//  - 방송실 PC 패널(브라우저 마이크) · 방송실 폰 패널(앱) · 카메라맨 큐 화면 아래 막대(앱)
import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { IC_TARGET_ALL, targetLabel, type IntercomMember, type IntercomStatus } from '@shared/intercom';
import {
  appIntercomSpeaker,
  appIntercomStart,
  appIntercomState,
  appIntercomStop,
  appIntercomTalk,
  canIntercom,
  type AppIntercomState,
} from '../lib/appBridge';
import { micAllowedHere, useWebIntercom } from '../lib/intercom';

export type PttMode = 'auto' | 'hold' | 'latch';
export type TalkMode = 'off' | 'hold' | 'latch';

/** 이보다 짧게 눌렀다 떼면 "탭" (자동 모드에서 켜 둠) */
const TAP_MS = 300;
const MODE_KEY = 'camcue.intercom.pttMode';

export const PTT_MODE_LABEL: Record<PttMode, string> = {
  auto: '자동',
  hold: '누르는 동안만',
  latch: '탭으로 켜고 끄기',
};
const PTT_MODE_HELP: Record<PttMode, string> = {
  auto: '짧게 탭하면 켜짐(다시 누르면 꺼짐), 길게 누르면 누르는 동안만',
  hold: '누르고 있는 동안만 말합니다. 손을 떼면 바로 꺼짐',
  latch: '탭하면 켜 둠, 다시 탭하면 끔',
};

export function loadPttMode(): PttMode {
  try {
    const v = localStorage.getItem(MODE_KEY);
    return v === 'hold' || v === 'latch' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function savePttMode(mode: PttMode) {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    // 이번 화면에서만
  }
}

const noFocus = (e: MouseEvent) => e.preventDefault();

/** 말하기 버튼. onTalk 로 원하는 상태(off · hold · latch)를 알려 줌 */
export function PttButton({
  mode,
  talk,
  onTalk,
  disabled,
  className = '',
  children,
}: {
  mode: PttMode;
  talk: TalkMode;
  onTalk: (t: TalkMode) => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const press = useRef<{ at: number; latched: boolean; id: number } | null>(null);
  const finish = (e: PointerEvent, cancel: boolean) => {
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    press.current = null;
    if (mode === 'hold') return onTalk('off');
    if (mode === 'latch') {
      if (!cancel) onTalk(p.latched ? 'off' : 'latch');
      return;
    }
    // 자동: 켜 둔 상태에서 누르면 끔 · 짧게 탭하면 켜 둠 · 길게 눌렀다 떼면 끔
    if (p.latched) {
      if (!cancel) onTalk('off');
      return;
    }
    onTalk(!cancel && performance.now() - p.at < TAP_MS ? 'latch' : 'off');
  };
  return (
    <button
      type="button"
      tabIndex={-1}
      className={`ic-ptt ${talk !== 'off' ? 'on' : ''} ${talk === 'latch' ? 'latched' : ''} ${className}`}
      disabled={disabled}
      onMouseDown={noFocus}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (disabled || press.current || e.button > 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        const latched = talk === 'latch';
        press.current = { at: performance.now(), latched, id: e.pointerId };
        if (mode !== 'latch' && !latched) onTalk('hold');
      }}
      onPointerUp={(e) => finish(e, false)}
      onPointerCancel={(e) => finish(e, true)}
      onLostPointerCapture={(e) => finish(e, true)}
    >
      {children}
    </button>
  );
}

export function pttHint(mode: PttMode): ReactNode {
  if (mode === 'hold') return '누르는 동안 말하기';
  if (mode === 'latch') return '탭하면 말하기 켜짐';
  // 자동: 두 줄로 고정 (좁은 버튼에서 "켜 / 둠" 처럼 끊기지 않게)
  return (
    <>
      누르면 말하기
      <br />
      탭하면 켜짐
    </>
  );
}

/** 대상: 전체 + 접속한 카메라 */
export function TargetChips({ value, onChange, cameras }: { value: number; onChange: (t: number) => void; cameras: number[] }) {
  const list = [...new Set([IC_TARGET_ALL, ...cameras, ...(value !== IC_TARGET_ALL ? [value] : [])])].sort((a, b) => a - b);
  return (
    <div className="ic-targets" onMouseDown={noFocus}>
      <span className="muted">대상</span>
      {list.map((t) => (
        <button key={t} type="button" tabIndex={-1} className={t === value ? 'on' : ''} onClick={() => onChange(t)}>
          {t === IC_TARGET_ALL ? '전체' : `CAM ${t}`}
        </button>
      ))}
    </div>
  );
}

/** 내가 들을 수 있는 말하는 사람 (카메라맨은 전체·나에게 온 것만, 방송실은 전부) */
export function audibleTalkers(status: IntercomStatus | null, me: number | null, camera: number | null): IntercomMember[] {
  return (status?.members ?? []).filter((m) => m.talking && m.id !== me && (camera === null || m.target === IC_TARGET_ALL || m.target === camera));
}

function talkerText(list: IntercomMember[], camera: number | null): string {
  return list.map((m) => (m.target !== IC_TARGET_ALL ? `${m.name} → ${camera !== null && m.target === camera ? '나에게만' : targetLabel(m.target)}` : m.name)).join(' · ');
}

export function MemberList({ status, me }: { status: IntercomStatus | null; me: number | null }) {
  if (!status) return null;
  return (
    <div className="ic-members">
      <span className="muted">참여 {status.members.length}</span>
      {status.members.length === 0 && <span className="muted">아무도 없음</span>}
      {status.members.map((m) => (
        <span key={m.id} className={`ic-member ${m.talking ? 'talking' : ''} ${m.id === me ? 'me' : ''}`}>
          {m.talking ? '🔊 ' : ''}
          {m.name}
          {m.id === me ? ' (나)' : ''}
          {m.talking && m.target !== IC_TARGET_ALL ? ` → ${targetLabel(m.target)}` : ''}
        </span>
      ))}
    </div>
  );
}

export function LevelMeter({ db, threshold, open }: { db: number; threshold: number | null; open: boolean }) {
  const pos = (v: number) => `${Math.max(0, Math.min(100, ((v + 60) / 60) * 100))}%`;
  return (
    <div className={`ic-meter ${open ? 'open' : ''}`} title={`입력 ${db} dB`}>
      <div className="ic-meter-fill" style={{ width: pos(db) }} />
      {threshold !== null && <div className="ic-meter-thr" style={{ left: pos(threshold) }} />}
    </div>
  );
}

// ───────── 방송실 PC (브라우저) ─────────
export function IntercomPcPanel({ status, compact = false }: { status: IntercomStatus | null; compact?: boolean }) {
  const [st, engine] = useWebIntercom();
  const [mode, setMode] = useState<PttMode>(loadPttMode);
  // 새로 고침 전에 켜 두었으면 다시 켬 (브라우저가 소리를 막아 두면 화면을 한 번 누르면 풀림)
  useEffect(() => {
    if (!engine.getState().running && engine.autoStart) void engine.start();
  }, [engine]);

  const myId = st.id;
  const cams = [...new Set((status?.members ?? []).filter((m) => m.role === 'cam' && m.camera !== null).map((m) => m.camera!))];
  const talkers = audibleTalkers(status, myId, null);
  const talk: TalkMode = st.latched ? 'latch' : st.holding ? 'hold' : 'off';
  const onTalk = (t: TalkMode) => (t === 'hold' ? engine.setHold(true) : engine.setLatched(t === 'latch'));
  const pttHere = status?.pttPanel != null && status.pttPanel === myId;
  const port = location.port ? `:${location.port}` : '';
  const head = (
    <header className="ic-head">
      <b>🎧 인터컴</b>
      {st.running ? (
        <span className={`ic-dot ${st.connected ? 'ok' : 'bad'}`}>{st.connected ? '연결됨' : '연결 중…'}</span>
      ) : (
        <span className="muted">방송실 ↔ 카메라맨 (Wi-Fi)</span>
      )}
      <span className="spacer" />
      {st.running && (
        <button type="button" className="ic-small" onMouseDown={noFocus} onClick={() => engine.stop()}>
          끄기
        </button>
      )}
    </header>
  );

  if (!st.running) {
    return (
      <section className={`ic-panel ${compact ? 'compact' : ''}`}>
        {head}
        <button type="button" className="primary ic-start" onMouseDown={noFocus} onClick={() => void engine.start()}>
          인터컴 켜기
        </button>
        {st.micError && <div className="ic-warn">{st.micError}</div>}
        <p className="ic-help">
          {micAllowedHere()
            ? '이 PC 의 마이크·스피커를 씁니다. 헤드셋을 권장합니다 (스피커 소리가 마이크로 다시 들어가 울리지 않게).'
            : `이 주소에서는 브라우저가 마이크를 막아 듣기만 됩니다. 말하려면 캠큐 PC 에서 http://localhost${port}/intercom 으로 여세요.`}
        </p>
        <MemberList status={status} me={null} />
      </section>
    );
  }

  const sendingLabel = st.apiPtt ? ' (스트림덱)' : st.gateEnabled && st.gateOpen && !st.holding && !st.latched ? ' (소리 감지)' : '';
  return (
    <section className={`ic-panel ${compact ? 'compact' : ''} ${st.talking ? 'talking' : ''}`}>
      {head}
      {st.suspended && <div className="ic-warn">🔇 브라우저가 소리를 멈춰 두었습니다 — 이 화면을 아무 곳이나 한 번 누르세요</div>}
      {st.mic === 'insecure' && (
        <div className="ic-warn">
          듣기 전용 — 이 주소에서는 마이크를 쓸 수 없습니다. 캠큐 PC 에서 <b>http://localhost{port}/intercom</b> 으로 여세요
        </div>
      )}
      {st.mic === 'starting' && <div className="ic-help">마이크 여는 중… (처음이면 브라우저가 허용을 묻습니다)</div>}
      {st.micError && <div className="ic-warn">{st.micError}</div>}
      {status && !status.udp && <div className="ic-warn">서버 인터컴 UDP 를 열지 못해 폰 앱은 참여할 수 없습니다 (캠큐 서버 창 확인)</div>}
      <div className={`ic-hearing ${talkers.length ? 'on' : ''}`}>{talkers.length ? `🔊 ${talkerText(talkers, null)}` : '발화자: 없음'}</div>
      <TargetChips value={st.target} onChange={(t) => engine.setTarget(t)} cameras={cams} />
      <PttButton mode={mode} talk={talk} onTalk={onTalk} disabled={st.mic !== 'on' || !st.connected}>
        {st.talking ? (
          <>
            ● 말하는 중 → {targetLabel(st.sendTarget)}
            {sendingLabel}
          </>
        ) : st.mic === 'on' ? (
          pttHint(mode)
        ) : (
          '마이크 없음'
        )}
        {st.latched && <small>켜짐 — 누르면 꺼짐</small>}
      </PttButton>
      <div className="ic-gate">
        <label onMouseDown={noFocus}>
          <input type="checkbox" checked={st.gateEnabled} onChange={(e) => engine.setGate(e.target.checked)} /> 소리 감지로 말하기{' '}
          <span className="muted">(스위치 달린 데스크 마이크)</span>
        </label>
        <LevelMeter db={st.levelDb} threshold={st.gateEnabled ? st.thresholdDb : null} open={st.gateEnabled && st.gateOpen} />
        {st.gateEnabled && (
          <div className="ic-row">
            <span className="muted">감도 문턱 {st.thresholdDb} dB</span>
            <input
              type="range"
              min={-60}
              max={-15}
              step={1}
              value={st.thresholdDb}
              onChange={(e) => engine.setThreshold(Number(e.target.value))}
              onPointerUp={(e) => e.currentTarget.blur()}
            />
          </div>
        )}
        {st.gateEnabled && <div className="ic-help">마이크 스위치를 켜고 말하면 자동으로 보냅니다. 잡음에 열리면 문턱을 올리세요 (받는 중에는 문턱 +10 dB).</div>}
      </div>
      <div className="ic-row ic-deck">
        <span className="muted">스트림덱</span>
        {pttHere ? (
          <b>이 화면이 받음</b>
        ) : (
          <button type="button" className="ic-small" disabled={st.mic !== 'on'} onMouseDown={noFocus} onClick={() => engine.claimPtt()}>
            이 화면으로 받기
          </button>
        )}
        {st.apiPtt && <span className="ic-on">● 스트림덱으로 말하는 중</span>}
      </div>
      <MemberList status={status} me={myId} />
      <details className="ic-settings">
        <summary>마이크·스피커 · 버튼 방식 · 스트림덱 연결</summary>
        <div className="ic-row">
          <span className="muted">마이크</span>
          <select value={st.inputId} onChange={(e) => void engine.selectInput(e.target.value)}>
            <option value="">기본 마이크</option>
            {st.inputs.filter((d) => d.id).map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
        </div>
        {st.canSelectOutput && (
          <div className="ic-row">
            <span className="muted">스피커</span>
            <select value={st.outputId} onChange={(e) => void engine.selectOutput(e.target.value)}>
              <option value="">기본 스피커</option>
              {st.outputs.filter((d) => d.id).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.label}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="ic-row">
          <span className="muted">마이크 크기 ×{st.inputGain.toFixed(1)}</span>
          <input type="range" min={0.5} max={4} step={0.1} value={st.inputGain} onChange={(e) => engine.setInputGain(Number(e.target.value))} onPointerUp={(e) => e.currentTarget.blur()} />
        </div>
        <div className="ic-row">
          <span className="muted">듣기 크기 ×{st.volume.toFixed(1)}</span>
          <input type="range" min={0} max={3} step={0.1} value={st.volume} onChange={(e) => engine.setVolume(Number(e.target.value))} onPointerUp={(e) => e.currentTarget.blur()} />
        </div>
        <div className="ic-row">
          <span className="muted">버튼 방식</span>
          <select
            value={mode}
            onChange={(e) => {
              const m = e.target.value as PttMode;
              setMode(m);
              savePttMode(m);
            }}
          >
            {(Object.keys(PTT_MODE_LABEL) as PttMode[]).map((m) => (
              <option key={m} value={m}>
                {PTT_MODE_LABEL[m]}
              </option>
            ))}
          </select>
        </div>
        <div className="ic-help">{PTT_MODE_HELP[mode]}</div>
        <div className="ic-help">
          <b>스트림덱 (Bitfocus Companion · Generic HTTP, POST)</b>
          <br />
          주소 <code>http://localhost{port}/api/intercom/ptt</code>
          <br />
          누를 때 <code>{'{"on":true}'}</code> · 뗄 때 <code>{'{"on":false}'}</code> · 켜고 끄기 버튼 <code>{'{"toggle":true}'}</code>
          <br />
          특정 카메라에게만 <code>{'{"on":true,"target":3}'}</code> · 다른 PC 의 Companion 은 헤더 <code>x-camcue-pin</code> 필요
          <br />
          마이크를 켠 화면 중 마지막으로 켠(또는 “이 화면으로 받기”) 화면이 받습니다. 떼기 신호가 3분 동안 안 오면 자동으로 끕니다.
        </div>
        <div className="ic-help mono">
          지연 흡수 {st.stats.delayMs}ms · 받음 {st.stats.rx} · 보냄 {st.stats.tx} · 늦음 {st.stats.late} · 버림 {st.stats.dropped}
        </div>
      </details>
    </section>
  );
}

// ───────── 안드로이드 앱 (네이티브 오디오) ─────────
export interface AppIntercom {
  enabled: boolean;
  state: AppIntercomState | null;
  start: () => string;
  stop: () => void;
  setTalk: (t: TalkMode, target?: number) => void;
  speaker: (on: boolean) => void;
}

export function useAppIntercom(): AppIntercom {
  const enabled = canIntercom();
  const [state, setState] = useState<AppIntercomState | null>(() => (enabled ? appIntercomState() : null));
  const raw = useRef('');
  const target = useRef(IC_TARGET_ALL);
  /** 마지막으로 앱에 보낸 말하기 상태 — 손을 뗀(off) 직후 반복 타이머가 hold 를 한 번 더 보내지 않게 바로 바꾼다 */
  const sent = useRef<'off' | 'hold' | 'latch'>('off');
  const refresh = useCallback(() => {
    const s = appIntercomState();
    const key = JSON.stringify(s);
    if (key === raw.current) return;
    raw.current = key;
    setState(s);
  }, []);
  useEffect(() => {
    if (!enabled) return;
    refresh();
    const t = setInterval(refresh, 250);
    return () => clearInterval(t);
  }, [enabled, refresh]);
  const talk = state?.talk ?? 'off';
  // 누르는 동안: 0.5초마다 다시 알려야 앱이 계속 보낸다 (웹 화면이 멈추면 앱이 1.5초 뒤 스스로 끔)
  useEffect(() => {
    if (talk !== 'hold') return;
    const t = setInterval(() => {
      if (sent.current === 'hold') appIntercomTalk('hold', target.current);
    }, 500);
    return () => clearInterval(t);
  }, [talk]);
  return {
    enabled,
    state,
    start: () => {
      const r = appIntercomStart();
      refresh();
      return r;
    },
    stop: () => {
      appIntercomStop();
      refresh();
    },
    setTalk: (t, tgt = target.current) => {
      target.current = tgt;
      sent.current = t;
      appIntercomTalk(t, tgt);
      refresh();
    },
    speaker: (on) => {
      appIntercomSpeaker(on);
      refresh();
    },
  };
}

const ROUTE_LABEL: Record<AppIntercomState['route'], string> = {
  bt: '🎧 블루투스',
  wired: '🎧 유선 이어폰',
  usb: '🎧 USB 헤드셋',
  speaker: '🔈 스피커로 듣는 중',
  none: '🔇 이어폰 없음 — 소리 꺼짐',
  starting: '오디오 준비 중…',
};

/** 앱 상태의 문제 한 줄 (없으면 null) */
function appProblem(s: AppIntercomState): string | null {
  if (s.permission === 'denied') return '마이크 권한이 없습니다 — 폰 설정 → 앱 → 캠큐 → 권한에서 마이크 허용';
  if (s.permission === 'asking') return '마이크 권한을 허용해 주세요';
  if (s.error) return s.error;
  if (!s.joined) return '인터컴 서버에 참여하는 중…';
  if (!s.connected) return '인터컴 서버 응답 없음 — 다시 연결하는 중…';
  return null;
}

export function routeText(s: AppIntercomState): string {
  return `${ROUTE_LABEL[s.route]}${s.route === 'bt' && s.routeName ? ` · ${s.routeName}` : ''}`;
}

/** 카메라맨 큐 화면 아래 인터컴 막대 (앱에서 인터컴을 켰을 때) */
export function CueIntercomBar({
  camera,
  status,
  app,
  mode,
  float = false,
}: {
  camera: number;
  status: IntercomStatus | null;
  app: AppIntercom;
  mode: PttMode;
  /** 단순 탈리 화면: 화면 아래에 띄움 */
  float?: boolean;
}) {
  const s = app.state;
  if (!app.enabled || !s?.on) return null;
  const talkers = audibleTalkers(status, s.id, camera);
  const problem = appProblem(s);
  const disabled = s.permission !== 'granted' || !s.joined;
  return (
    <div className={`cs-ic ${float ? 'float' : ''} ${s.sending ? 'sending' : ''} ${talkers.length || s.hearing.length ? 'hearing' : ''}`}>
      <div className="cs-ic-info">
        {talkers.length > 0 ? (
          <div className="cs-ic-talker">🔊 {talkerText(talkers, camera)}</div>
        ) : s.hearing.length > 0 ? (
          <div className="cs-ic-talker">🔊 {s.hearingPrivate ? '방송실 → 나에게만' : '말하는 중'}</div>
        ) : (
          <div className="cs-ic-quiet">인터컴 · 발화자: 없음</div>
        )}
        {problem ? (
          <div className="cs-ic-warn">{problem}</div>
        ) : (
          <div className={`cs-ic-route ${s.route === 'none' ? 'bad' : ''}`}>
            {routeText(s)}
            {s.route === 'none' && (
              <button type="button" onClick={() => app.speaker(true)}>
                스피커로 듣기
              </button>
            )}
            {s.route === 'speaker' && (
              <button type="button" onClick={() => app.speaker(false)}>
                끄기
              </button>
            )}
          </div>
        )}
      </div>
      <PttButton mode={mode} talk={s.talk} onTalk={(t) => app.setTalk(t, IC_TARGET_ALL)} disabled={disabled} className="cs-ic-ptt">
        {s.sending ? '● 말하는 중' : pttHint(mode)}
        {s.talk === 'latch' && <small>켜짐 — 누르면 꺼짐</small>}
      </PttButton>
    </div>
  );
}

/** 방송실 폰(앱) 인터컴 화면 */
export function IntercomAppPanel({ status }: { status: IntercomStatus | null }) {
  const app = useAppIntercom();
  const [mode, setMode] = useState<PttMode>(loadPttMode);
  const [target, setTarget] = useState(IC_TARGET_ALL);
  const [startMsg, setStartMsg] = useState<string | null>(null);
  const s = app.state;
  const cams = [...new Set((status?.members ?? []).filter((m) => m.role === 'cam' && m.camera !== null).map((m) => m.camera!))];
  if (!s?.on) {
    return (
      <section className="ic-panel app">
        <header className="ic-head">
          <b>🎧 인터컴 · 방송실</b>
        </header>
        <button
          type="button"
          className="primary ic-start"
          onClick={() => {
            const r = app.start();
            setStartMsg(r.startsWith('error:') ? r.slice(6) : r === 'permission' ? '마이크 권한을 허용해 주세요' : null);
          }}
        >
          인터컴 켜기
        </button>
        {startMsg && <div className="ic-warn">{startMsg}</div>}
        <p className="ic-help">블루투스 이어폰(통화용 마이크) 또는 유선 이어폰을 연결하세요. 이어폰이 없으면 소리는 꺼져 있습니다 (울림 방지).</p>
        <MemberList status={status} me={null} />
      </section>
    );
  }
  const talkers = audibleTalkers(status, s.id, null);
  const problem = appProblem(s);
  const changeTarget = (t: number) => {
    setTarget(t);
    if (s.talk !== 'off') app.setTalk(s.talk, t);
  };
  return (
    <section className={`ic-panel app ${s.sending ? 'talking' : ''}`}>
      <header className="ic-head">
        <b>🎧 인터컴 · 방송실</b>
        <span className={`ic-dot ${s.connected ? 'ok' : 'bad'}`}>{s.connected ? '연결됨' : '연결 중…'}</span>
        <span className="spacer" />
        <button type="button" className="ic-small" onClick={() => app.stop()}>
          끄기
        </button>
      </header>
      {problem && <div className="ic-warn">{problem}</div>}
      <div className={`ic-route ${s.route === 'none' ? 'bad' : ''}`}>
        {routeText(s)}
        {s.route === 'none' && (
          <button type="button" className="ic-small" onClick={() => app.speaker(true)}>
            스피커로 듣기
          </button>
        )}
        {s.route === 'speaker' && (
          <button type="button" className="ic-small" onClick={() => app.speaker(false)}>
            스피커 끄기
          </button>
        )}
      </div>
      <div className={`ic-hearing ${talkers.length ? 'on' : ''}`}>{talkers.length ? `🔊 ${talkerText(talkers, null)}` : '발화자: 없음'}</div>
      <TargetChips value={target} onChange={changeTarget} cameras={cams} />
      <PttButton mode={mode} talk={s.talk} onTalk={(t) => app.setTalk(t, target)} disabled={s.permission !== 'granted' || !s.joined} className="big">
        {s.sending ? `● 말하는 중 → ${targetLabel(target)}` : pttHint(mode)}
        {s.talk === 'latch' && <small>켜짐 — 누르면 꺼짐</small>}
      </PttButton>
      <MemberList status={status} me={s.id} />
      <div className="ic-row">
        <span className="muted">버튼 방식</span>
        <select
          value={mode}
          onChange={(e) => {
            const m = e.target.value as PttMode;
            setMode(m);
            savePttMode(m);
          }}
        >
          {(Object.keys(PTT_MODE_LABEL) as PttMode[]).map((m) => (
            <option key={m} value={m}>
              {PTT_MODE_LABEL[m]}
            </option>
          ))}
        </select>
      </div>
      <div className="ic-help">{PTT_MODE_HELP[mode]}</div>
      <div className="ic-help mono">
        지연 흡수 {s.delayMs}ms{s.rttMs != null ? ` · 서버 왕복 ${s.rttMs}ms` : ''}
      </div>
    </section>
  );
}
