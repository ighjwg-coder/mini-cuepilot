// 카메라맨용 CueScreen (/cam/:n)
// 한눈에: ① 상태 띠(ON AIR / 다음 차례 / 대기) + 카운트다운 → ② 내 샷 → ③ 메모 카드 → ④ 그 뒤 내 샷 (몇 개 후)
// 색 약속: 빨강 = ON AIR 전용. 차례가 다가오면 흰색 → 노랑 → 주황으로만 바뀌고 5초 전부터 흔들린다.
// 단순 탈리(설정 또는 /cam/N?view=tally): 화면 전체가 탈리 램프 — 송출 중 빨강 / PVW 초록 / 그 외 어둡게.
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { cameraView, cueDurationMs, cueElapsedMs, currentAct, isStandby, upcoming, type UpcomingCue } from '@shared/engine';
import { parseNote } from '@shared/note';
import { isRealTally } from '@shared/protocol';
import { MAX_CAMERA, MIN_CAMERA, type Cue, type Service } from '@shared/types';
import type { EngineState } from '@shared/engine';
import { SHOT_LABEL, cameraColor, formatClock } from '../lib/format';
import { useShow, useTicker } from '../lib/useShow';
import { useWakeLock } from '../lib/useWakeLock';
import { canPgm, canSetOrientation, inApp, notifyPgmButton, openPgmSettings, pgmOn, setOrientation, togglePgm, vibrate } from '../lib/appBridge';
import { loadCueSettings, saveCueSettings, type CueSettings } from '../lib/cueSettings';
import { AppUpdateBar, useReloadOnServerUpdate } from '../components/AppUpdate';
import { CueIntercomBar, loadPttMode, savePttMode, useAppIntercom, type PttMode } from '../components/Intercom';
import './cuescreen.css';

/** 이 시간(ms) 안으로 들어오면 색이 변하기 시작 */
const URGENT_FROM_MS = 10_000;
/** 이 시간(ms) 안이면 흔들림 */
const SHAKE_FROM_MS = 5_000;
/**
 * GO 직후 이 시간(ms) 동안은 실제 탈리가 따라오는 중으로 본다.
 * (캠큐는 GO 즉시 큐를 넘기지만 실제 탈리는 스위처를 거쳐 조금 늦게 들어온다)
 */
const SWITCH_GRACE_MS = 1500;
/** 큐시트가 바뀌어 내 다음 샷이 달라졌을 때 알림을 보여 주는 시간 */
const CHANGED_NOTICE_MS = 6000;

/** 메모 길이에 따라 글자 크기 단계 (긴 메모가 화면 밖으로 잘리지 않도록) */
export function noteSizeClass(text: string): string {
  const n = [...text].length;
  if (n > 90) return 'cs-note-xs';
  if (n > 55) return 'cs-note-s';
  if (n > 28) return 'cs-note-m';
  return '';
}

export function CueScreenPage() {
  const n = Number(useParams().n);
  if (!Number.isInteger(n) || n < MIN_CAMERA || n > MAX_CAMERA) {
    return (
      <div className="cs cs-invalid">
        카메라 번호는 {MIN_CAMERA}~{MAX_CAMERA} 입니다. 예: <b>/cam/1</b>
      </div>
    );
  }
  return <CueScreen camera={n} />;
}

type Phase = 'onair' | 'next' | 'standby' | 'idle' | 'offline';

function CueScreen({ camera }: { camera: number }) {
  const { connected, service, snapshot, serverNow, clients, intercom, server } = useShow('cam', camera);
  const wake = useWakeLock();
  // 앱에서는 화면 유지·전체 화면을 앱이 처리 → 바로 시작
  const [started, setStarted] = useState(inApp);
  const [settings, setSettings] = useState<CueSettings>(loadCueSettings);
  // 주소로 화면 모드를 고정할 수 있다 (/cam/1?view=tally) — 폰마다 설정을 만지지 않아도 되게
  const [search, setSearch] = useSearchParams();
  const urlView = search.get('view');
  const simple = urlView === 'tally' || (urlView !== 'cue' && settings.view === 'tally');
  /** 설정에서 고른 모드가 우선 — 주소의 ?view= 는 지워서 다시 덮어쓰지 않게 */
  const pickView = (view: CueSettings['view']) => {
    setSettings((s) => ({ ...s, view }));
    if (urlView) setSearch({}, { replace: true });
  };
  const [showSettings, setShowSettings] = useState(false);
  // PGM 모니터 (NDI®, 안드로이드 앱 v0.1.4~): 버튼을 웹 화면 위쪽에 두고 앱의 구석 버튼은 숨긴다
  const pgmAvailable = canPgm();
  const [pgm, setPgm] = useState(() => pgmOn());
  useEffect(() => {
    if (pgmAvailable) notifyPgmButton();
  }, [pgmAvailable]);
  const pgmButton = pgmAvailable ? (
    <button className={`cs-pgm ${pgm ? 'on' : ''}`} onClick={() => setPgm(togglePgm())} aria-label="PGM 영상 (NDI)">
      PGM
    </button>
  ) : null;
  // 인터컴 (안드로이드 앱 v0.1.6~): 위쪽 🎧 로 켜고 끄기, 켜면 아래에 말하기 막대
  const ic = useAppIntercom();
  const [icMode, setIcMode] = useState<PttMode>(loadPttMode);
  const [icNotice, setIcNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!icNotice) return;
    const t = setTimeout(() => setIcNotice(null), 5000);
    return () => clearTimeout(t);
  }, [icNotice]);
  const icOn = !!ic.state?.on;
  const toggleIntercom = () => {
    if (icOn) return ic.stop();
    const r = ic.start();
    if (r.startsWith('error:')) setIcNotice(r.slice(6));
    else if (r === 'permission') setIcNotice('마이크 권한을 허용하면 인터컴이 켜집니다');
  };
  const icButton = ic.enabled ? (
    <button className={`cs-pgm cs-icbtn ${icOn ? 'on' : ''} ${ic.state?.sending ? 'sending' : ''}`} onClick={toggleIntercom} aria-label="인터컴">
      🎧
    </button>
  ) : null;
  const pickIcMode = (m: PttMode) => {
    setIcMode(m);
    savePttMode(m);
  };
  const icNoticeEl = icNotice ? <div className="cs-ic-notice">{icNotice}</div> : null;
  const [showList, setShowList] = useState(false);
  const [changedAt, setChangedAt] = useState(0);
  useTicker(100);

  useEffect(() => {
    document.title = `CAM ${camera} · CueScreen`;
  }, [camera]);

  useEffect(() => {
    saveCueSettings(settings);
    setOrientation(settings.orientation);
  }, [settings]);

  const now = serverNow();
  const state = snapshot?.state;
  /** 큐 진행 전(대기) */
  const standby = !state || isStandby(state);
  const view = service && state ? cameraView(service, state, now, camera) : null;
  const tally = snapshot?.tally;
  const switcherMode = snapshot?.atem.mode;
  /** 캠큐가 컷을 보내지 않는 운영 (스위처 사용 안 함 · ATEM 탈리만) — GO 해도 탈리가 따라오지 않는다 */
  const noCut = !!snapshot?.atem.tallyOnly || switcherMode === 'disabled';
  const act = service && state ? currentAct(service, state) : null;

  // ── 탈리 판단 ──
  const onAirCams = tally ? (tally.onAir ?? (tally.program === null ? [] : [tally.program])) : [];
  /** 스위처·GPI 가 알려 준 실제 탈리인가 (아니면 큐 진행·캠큐 명령 기준 추정) */
  const realTally = isRealTally(tally);
  /**
   * 추정 탈리: ① 스위처를 쓰도록 설정했는데 연결이 끊겨 큐 기준으로 보여 주는 중
   * ② GPI 접점 컷·이케가미처럼 스위처 상태를 읽지 못해 "캠큐가 보낸 컷" 기준 (패널 수동 컷은 모름)
   */
  const byCommand = tally?.source === 'command';
  const rehearsal = !!snapshot?.rehearsal;
  const estimated = rehearsal || byCommand || (tally?.source === 'engine' && switcherMode !== undefined && switcherMode !== 'disabled');
  /** 같은 카메라 번호를 고른 화면 수 (번호 착각 확인용) */
  const sameCamScreens = clients.filter((c) => c.role === 'cam' && c.camera === camera).length;
  const sinceSwitch = state?.lastTransition ? now - state.lastTransition.at : Infinity;
  const switching = sinceSwitch < SWITCH_GRACE_MS;
  const isCurrent = !!view?.current;
  const tallyOn = onAirCams.includes(camera);
  /** 내 큐로 막 넘어왔고 실제 탈리가 따라오는 중 */
  const pending = !noCut && (realTally || byCommand) && isCurrent && !tallyOn && switching;
  const onAir = connected && (tallyOn || pending);
  /** 큐와 상관없이 실제로 송출 중 (패널에서 수동 컷) */
  const manualOnAir = connected && realTally && tallyOn && !isCurrent && !switching;
  /** 큐로는 내 차례인데 실제로는 송출되지 않음 */
  const notOnAir = connected && realTally && isCurrent && !tallyOn && !switching;
  // 실제 스위처 PVW 를 아는 경우(ATEM)만 PVW 표시. GPI·이케가미 모드의 "PVW" 는 캠큐 내부 값이라 표시하지 않는다
  /**
   * 내가 송출 중이 아닐 때 "지금 무엇이 나가는지": 다른 유인 카메라면 번호, 실측 탈리인데 어떤 카메라도 안 켜졌으면
   * PPT·천장 카메라 같은 카메라 외 소스. 스위처가 소스 이름까지 알려 주면(이케가미 랜 탈리) 그 이름으로
   */
  const othersOnAir = onAirCams.filter((n) => n !== camera);
  const labels = tally?.onAirLabels ?? [];
  const nowLine =
    !connected || tallyOn
      ? null
      : othersOnAir.length > 0 || labels.length > 0
        ? `현재 송출 : ${[...othersOnAir.map((n) => `CAM ${n}`), ...labels].join(' + ')}`
        : realTally && !rehearsal
          ? '현재 송출 : 카메라 외 소스 (PPT · 천장 등)'
          : null;
  const showPvw = connected && !onAir && tally?.preview === camera && (switcherMode === 'real' || switcherMode === 'mock' || switcherMode === 'vmix' || switcherMode === 'obs');

  // ON AIR 중인 내 큐의 남은 시간
  let liveRemaining: number | null = null;
  if (view?.current && act && state) {
    const dur = cueDurationMs(act, state.cueIndex);
    liveRemaining = dur != null ? dur - cueElapsedMs(state, now) : null;
  }

  const next = view?.next ?? null;
  const mainCue: Cue | null = view?.current ?? next?.cue ?? null;
  const upcomingCue: UpcomingCue | null = view?.current ? next : (view?.afterNext ?? null);

  const phase: Phase = !connected
    ? 'offline'
    : onAir
      ? 'onair'
      : !service || !mainCue
        ? 'idle'
        : notOnAir
          ? 'standby'
          : next?.cuesAway === 1
            ? 'next'
            : 'standby';

  // 긴박도 0~1: 카운트다운이 10초 안으로 들어오면 증가 (수동 GO 가 낀 ≈ 예상 시간도 포함).
  // 시간을 모르는 바로 다음 차례는 0.45(노랑)
  const eta = !view?.current && next && next.etaMs != null && (next.exact || next.cuesAway === 1) ? next.etaMs : null;
  let urgency = 0;
  if ((phase === 'next' || phase === 'standby') && !notOnAir) {
    if (eta != null && eta <= URGENT_FROM_MS) urgency = 1 - Math.max(0, eta) / URGENT_FROM_MS;
    else if (phase === 'next') urgency = 0.45;
  }
  const shaking = !notOnAir && eta != null && eta <= SHAKE_FROM_MS && eta > 0;
  const urgentColor = urgencyColor(urgency);
  /** 예상 시간이 지났는데 아직 GO 가 안 됨 (수동 진행) */
  const waitingGo = next != null && next.etaMs != null && next.etaMs <= 0 && !next.exact;

  // ── 진동 ──
  // ON AIR 순간 진동은 카메라가 흔들릴 수 있어 설정에서 켠 경우만. 예고 진동은 정확한 시간일 때만
  const wasOnAir = useRef(false);
  useEffect(() => {
    if (tallyOn && !wasOnAir.current && started && settings.vibrate === 'all') vibrate([400]);
    wasOnAir.current = tallyOn;
  }, [tallyOn, started, settings.vibrate]);
  // ── 큐시트 변경 알림: 같은 진행 위치인데 내 지금/다음 샷 내용이 바뀌었으면 (라이브 중 에디터 저장) ──
  const mineSig = view ? [view.current, view.next?.cue, view.afterNext?.cue].map((c) => (c ? `${c.id}|${c.shotSize}|${c.note}|${c.camera}` : '-')).join('/') : '';
  const posKey = state ? `${state.actIndex}:${state.cueIndex}` : '';
  const lastSig = useRef<{ service: Service | null; pos: string; sig: string } | null>(null);
  useEffect(() => {
    const prev = lastSig.current;
    lastSig.current = { service, pos: posKey, sig: mineSig };
    if (!prev || !service || prev.service === service || prev.service?.id !== service.id) return;
    if (prev.pos === posKey && prev.sig !== mineSig) {
      setChangedAt(Date.now());
      if (started && settings.vibrate !== 'off') vibrate([80, 60, 80, 60, 80]);
    }
  }, [service, posKey, mineSig, started, settings.vibrate]);
  const changed = Date.now() - changedAt < CHANGED_NOTICE_MS;

  const nextId = next?.cue.id ?? null;
  const exactEta = next?.exact ? eta : null;
  const warned = useRef<string | null>(null);
  useEffect(() => {
    if (!started || settings.vibrate === 'off' || exactEta == null || nextId == null) return;
    if (exactEta <= 3000 && exactEta > 0 && warned.current !== nextId) {
      warned.current = nextId;
      vibrate([120, 100, 120]);
    }
  }, [exactEta, nextId, started, settings.vibrate]);

  const start = () => {
    setStarted(true);
    wake.acquire();
    document.documentElement.requestFullscreen?.().catch(() => {});
  };

  const note = mainCue ? parseNote(mainCue.note) : null;
  const style = {
    '--cam': cameraColor(camera),
    '--urgent': urgentColor,
    '--shake': `${(0.4 + urgency * 1.2).toFixed(2)}vmin`,
    filter: settings.brightness < 100 ? `brightness(${settings.brightness / 100})` : undefined,
  } as CSSProperties;

  // 화면 새로고침·앱 업데이트 알림은 행사 진행 중이 아니고 내 카메라가 송출 중이 아닐 때만 (설치하면 앱이 잠시 닫힘)
  const idle = standby && phase !== 'onair';
  useReloadOnServerUpdate(server, idle);

  if (simple) {
    const look = !connected ? 'off' : onAir ? 'onair' : showPvw ? 'pvw' : 'off';
    return (
      <div className={`cs cs-simple cs-simple-${look} ${look === 'onair' && estimated ? 'cs-simple-est' : ''}`} style={style}>
        <header className="cs-header cs-simple-top">
          <span className="cs-simple-label">CAM {camera}</span>
          {/* 표시들은 이 칸 안에서만 줄바꿈 — CAM 번호·오른쪽 버튼은 한 줄 유지 */}
          <span className="cs-tags">
            {rehearsal && connected && <span className="cs-estimate cs-rehearsal">리허설</span>}
            {estimated && !rehearsal && connected && <span className="cs-estimate">{byCommand ? '탈리 추정 · 명령 기준' : '탈리 추정'}</span>}
            {sameCamScreens > 1 && <span className="cs-estimate cs-dup">CAM {camera} 화면 {sameCamScreens}대</span>}
          </span>
          <span className={`cs-conn ${connected ? 'ok' : 'bad'}`}>{connected ? '●' : '● 재연결 중'}</span>
          {icButton}
          {pgmButton}
          <button className="cs-gear" onClick={() => setShowSettings(true)} aria-label="화면 설정">
            ⚙
          </button>
        </header>
        <div className="cs-simple-cam">{camera}</div>
        <div className="cs-simple-state">
          {look === 'onair' ? `ON AIR${rehearsal ? ' (리허설)' : estimated ? ' (추정)' : ''}` : look === 'pvw' ? 'PVW' : connected ? '대기' : ''}
        </div>
        {look !== 'onair' && phase === 'next' && <div className="cs-simple-next">▶ 다음이 내 차례</div>}
        {look !== 'onair' && nowLine && <div className="cs-simple-now">{nowLine}</div>}
        <CueIntercomBar camera={camera} status={intercom} app={ic} mode={icMode} float />
        {icNoticeEl}

        {phase === 'offline' && (
          <div className="cs-offline-cover">
            <b>연결 끊김</b>
            <span>지금 탈리를 알 수 없습니다</span>
            <small>자동으로 다시 연결하는 중… 카메라 위 탈리 램프를 보세요</small>
          </div>
        )}
        {showSettings && (
          <SettingsPanel
            settings={settings}
            view={simple ? 'tally' : 'cue'}
            onView={pickView}
            onChange={setSettings}
            onClose={() => setShowSettings(false)}
            icMode={ic.enabled ? icMode : null}
            onIcMode={pickIcMode}
          />
        )}
        {!started && (
          <button className="cs-start" onClick={start}>
            <span className="cs-cam" style={{ fontSize: '14vmin' }}>
              CAM {camera}
            </span>
            <span>화면을 탭해서 시작 · 단순 탈리</span>
            <small>화면 꺼짐 방지 · 전체 화면</small>
          </button>
        )}
        <AppUpdateBar server={server} idle={idle} />
      </div>
    );
  }

  // 수동 컷으로 송출 중: 지금 찍어야 할 샷 = 큐시트의 내 다음 큐. 그 큐가 아직 뒤에 있으면 몇 개 후인지도 (진행 위치와 어긋남을 바로 알게)
  const mainLabel = view?.current
    ? notOnAir
      ? '큐상 지금 내 차례 · 실제 송출 아님'
      : '지금 내 샷'
    : manualOnAir
      ? `이번 큐에서 찍을 샷${next && next.cuesAway > 1 ? ` · 큐시트상 ${next.cuesAway}개 후 차례` : ''}`
      : '다음 내 샷';

  return (
    <div
      className={`cs cs-${phase} ${showPvw ? 'cs-pvw' : ''} ${settings.blink ? '' : 'cs-noblink'} ${phase === 'onair' && estimated ? 'cs-onair-est' : ''}`}
      style={style}
    >
      <div className="cs-tally" aria-hidden />

      <header className="cs-header">
        <span className="cs-cam">CAM {camera}</span>
        {/* 표시들은 이 칸 안에서만 줄바꿈 — CAM 번호·오른쪽 버튼은 한 줄 유지 */}
        <span className="cs-tags">
          {showPvw && <span className="cs-pvw-tag">PVW</span>}
          {rehearsal && connected && <span className="cs-estimate cs-rehearsal">리허설</span>}
          {estimated && !rehearsal && connected && <span className="cs-estimate">{byCommand ? '탈리 추정 · 명령 기준' : '탈리 추정'}</span>}
          {sameCamScreens > 1 && <span className="cs-estimate cs-dup">CAM {camera} 화면 {sameCamScreens}대</span>}
        </span>
        {state?.held && <span className="cs-hold">HOLD</span>}
        <span className={`cs-conn ${connected ? 'ok' : 'bad'}`}>{connected ? '●' : '● 재연결 중'}</span>
        {icButton}
        {pgmButton}
        <button className="cs-gear" onClick={() => setShowList(true)} aria-label="내 큐 목록">
          ☰
        </button>
        <button className="cs-gear" onClick={() => setShowSettings(true)} aria-label="화면 설정">
          ⚙
        </button>
      </header>

      {/* ① 상태 띠 + 카운트다운 */}
      <section className={`cs-band ${shaking ? 'cs-shake' : ''}`}>
        {phase === 'onair' && (
          <>
            <span className="cs-band-title">● ON AIR{rehearsal ? ' (리허설)' : estimated ? ' (추정)' : ''}</span>
            {liveRemaining != null && <span className="cs-band-time cs-mono">{formatClock(liveRemaining)}</span>}
          </>
        )}
        {phase === 'standby' && notOnAir && <span className="cs-band-title">큐상 내 차례 · 송출 아님</span>}
        {(phase === 'next' || phase === 'standby') && !notOnAir && next && (
          <>
            <span className="cs-band-title">{phase === 'next' ? '▶ 다음이 내 차례' : '대기'}</span>
            <span className="cs-band-time">
              {waitingGo ? (
                <span>GO 대기</span>
              ) : next.etaMs != null ? (
                <span className="cs-mono">
                  {next.exact ? '' : '≈'}
                  {formatClock(next.etaMs)}
                </span>
              ) : (
                <span>{next.cuesAway === 1 ? 'GO 하면 바로' : `큐 ${next.cuesAway}개 후`}</span>
              )}
            </span>
          </>
        )}
        {phase === 'idle' && <span className="cs-band-title">{service ? `남은 CAM ${camera} 큐 없음` : '로드된 행사 없음'}</span>}
        {phase === 'offline' && <span className="cs-band-title">연결 끊김 — 탈리 정보 없음</span>}
      </section>
      {phase !== 'onair' && phase !== 'offline' && next && next.etaMs != null && !next.exact && !notOnAir && (
        <div className="cs-band-sub">{waitingGo ? '예상 시간이 지났습니다 — 디렉터 GO 를 기다리는 중' : '수동 GO 포함 예상 시간'}</div>
      )}
      {phase === 'onair' && (
        <div className="cs-band-sub">
          {rehearsal
            ? '리허설 — 실제 송출이 아닙니다, 카메라 탈리 램프 확인'
            : manualOnAir
            ? '수동 컷 — 큐와 별개로 송출 중'
            : byCommand
              ? '캠큐가 보낸 컷 기준 — 패널 수동 컷은 모름, 카메라 탈리 램프 확인'
              : liveRemaining != null
                ? '이 샷 남은 시간'
                : '다음 GO 까지 유지'}
        </div>
      )}
      {notOnAir && <div className="cs-band-sub">패널에서 다른 카메라로 컷됨 — 디렉터 확인</div>}
      {phase !== 'onair' && nowLine && <div className="cs-now">{nowLine}</div>}

      {changed && <div className="cs-changed">✎ 큐시트가 바뀌었습니다 — 내 샷을 다시 확인하세요</div>}

      {/* ② 내 샷 + ③ 메모 */}
      <main className="cs-main">
        {mainCue && note && (
          <>
            <div className="cs-label">{mainLabel}</div>
            <div className="cs-shot">
              {mainCue.shotSize}
              <span className="cs-shot-ko">{SHOT_LABEL[mainCue.shotSize]}</span>
            </div>
            {note.text && (
              <div className={`cs-note ${noteSizeClass(note.text)} ${note.important ? 'important' : ''} ${shaking ? 'cs-shake' : ''}`}>
                {note.important && <span className="cs-note-mark">⚠ 중요</span>}
                {note.text}
              </div>
            )}
          </>
        )}
        {!mainCue && manualOnAir && <div className="cs-label">큐에 없는 송출 — 수동 컷</div>}
      </main>

      {/* ④ 그 뒤 내 샷 */}
      <footer className="cs-footer">
        {upcomingCue && (
          <div className="cs-after">
            {/* 지금 진행 위치 기준으로 몇 개 후인지 먼저 */}
            <span className="cs-label">{etaText(upcomingCue)}</span> <b>{upcomingCue.cue.shotSize}</b> <AfterNote note={upcomingCue.cue.note} />
          </div>
        )}
        <div className="cs-meta">
          <span>{act ? act.title : (service?.title ?? '')}</span>
          <span className="cs-spacer" />
          <span className="cs-dim">{inApp ? '앱 · 화면 유지 ON' : wakeLabel(wake.mode)}</span>
        </div>
      </footer>
      <CueIntercomBar camera={camera} status={intercom} app={ic} mode={icMode} />
      {icNoticeEl}

      {phase === 'offline' && (
        <div className="cs-offline-cover">
          <b>연결 끊김</b>
          <span>지금 탈리를 알 수 없습니다</span>
          <small>자동으로 다시 연결하는 중… 카메라 위 탈리 램프를 보세요</small>
        </div>
      )}

      {showList && service && state && (
        <MyCueList service={service} state={state} now={now} camera={camera} onClose={() => setShowList(false)} />
      )}

      {showSettings && (
          <SettingsPanel
            settings={settings}
            view={simple ? 'tally' : 'cue'}
            onView={pickView}
            onChange={setSettings}
            onClose={() => setShowSettings(false)}
            icMode={ic.enabled ? icMode : null}
            onIcMode={pickIcMode}
          />
        )}

      {!started && (
        <button className="cs-start" onClick={start}>
          <span className="cs-cam" style={{ fontSize: '14vmin' }}>
            CAM {camera}
          </span>
          <span>화면을 탭해서 시작</span>
          <small>화면 꺼짐 방지 · 전체 화면</small>
        </button>
      )}
      <AppUpdateBar server={server} idle={idle} />
    </div>
  );
}

/** 내 큐 전체 목록 (예배 전 브리핑·준비용). 지난 큐는 흐리게 */
function MyCueList({ service, state, now, camera, onClose }: { service: Service; state: EngineState; now: number; camera: number; onClose: () => void }) {
  const ahead = new Map(upcoming(service, state, now, Infinity).map((u) => [u.cue.id, u]));
  const rows = service.acts.flatMap((act, a) =>
    act.cues.flatMap((cue, c) => (cue.camera === camera ? [{ act, a, c, cue }] : [])),
  );
  const isNow = (a: number, c: number) => a === state.actIndex && c === state.cueIndex;
  return (
    <div className="cs-settings" onClick={onClose}>
      <div className="cs-settings-box cs-list-box" onClick={(e) => e.stopPropagation()}>
        <h2>CAM {camera} 큐 목록 ({rows.length})</h2>
        <div className="cs-list">
          {rows.length === 0 && <div className="cs-dim">이 행사에 CAM {camera} 큐가 없습니다</div>}
          {rows.map(({ act, a, c, cue }) => {
            const u = ahead.get(cue.id);
            const n = parseNote(cue.note);
            return (
              <div key={cue.id} className={`cs-list-row ${isNow(a, c) ? 'now' : u ? '' : 'past'}`}>
                <div className="cs-list-where">
                  {act.title} #{c + 1}
                  {cue.section ? ` · ${cue.section}` : ''}
                  <span className="cs-dim">{isNow(a, c) ? ' · 지금' : u ? ` · ${etaText(u)}` : ''}</span>
                </div>
                <div>
                  <b>{cue.shotSize}</b> <span className="cs-dim">{SHOT_LABEL[cue.shotSize]}</span>{' '}
                  {n.important ? <span className="cs-after-important">⚠ {n.text}</span> : n.text}
                </div>
              </div>
            );
          })}
        </div>
        <button className="cs-settings-close" onClick={onClose}>
          닫기
        </button>
      </div>
    </div>
  );
}

function SettingsPanel({
  settings,
  view,
  onView,
  onChange,
  onClose,
  icMode,
  onIcMode,
}: {
  settings: CueSettings;
  /** 지금 보이는 화면 모드 (주소 ?view= 포함) */
  view: CueSettings['view'];
  onView: (v: CueSettings['view']) => void;
  onChange: (s: CueSettings) => void;
  onClose: () => void;
  /** 인터컴 말하기 버튼 방식 (인터컴을 쓸 수 있는 앱에서만, 아니면 null) */
  icMode: PttMode | null;
  onIcMode: (m: PttMode) => void;
}) {
  const set = (patch: Partial<CueSettings>) => onChange({ ...settings, ...patch });
  return (
    <div className="cs-settings" onClick={onClose}>
      <div className="cs-settings-box" onClick={(e) => e.stopPropagation()}>
        <h2>화면 설정</h2>
        <Choice
          label="화면 모드"
          value={view}
          options={[
            ['cue', '큐 화면'],
            ['tally', '단순 탈리'],
          ]}
          onChange={onView}
          help="단순 탈리: 샷·메모 없이 화면 전체가 탈리 램프가 됩니다 (송출 중 빨강). 주소 끝에 ?view=tally 를 붙여도 됩니다"
        />
        <Choice
          label="진동"
          value={settings.vibrate}
          options={[
            ['off', '끔'],
            ['warn', '3초 전 예고만'],
            ['all', '예고 + ON AIR'],
          ]}
          onChange={(v) => set({ vibrate: v })}
          help="폰을 카메라에 붙였다면 ON AIR 진동은 끄세요 (망원에서 화면이 흔들릴 수 있음)"
        />
        <Choice
          label="밝기"
          value={String(settings.brightness)}
          options={[
            ['100', '100%'],
            ['70', '70%'],
            ['45', '45%'],
            ['25', '25%'],
          ]}
          onChange={(v) => set({ brightness: Number(v) })}
          help="어두운 공간에서는 낮추세요"
        />
        <Choice
          label="ON AIR 깜빡임"
          value={settings.blink ? 'on' : 'off'}
          options={[
            ['on', '켬'],
            ['off', '끔'],
          ]}
          onChange={(v) => set({ blink: v === 'on' })}
        />
        {canSetOrientation() && (
          <Choice
            label="화면 방향"
            value={settings.orientation}
            options={[
              ['auto', '자동 회전'],
              ['portrait', '세로 고정'],
              ['landscape', '가로 고정'],
            ]}
            onChange={(v) => set({ orientation: v })}
          />
        )}
        {icMode && (
          <Choice
            label="인터컴 말하기 버튼"
            value={icMode}
            options={[
              ['auto', '자동'],
              ['hold', '누르는 동안'],
              ['latch', '탭 켜고 끄기'],
            ]}
            onChange={onIcMode}
            help="자동: 짧게 탭하면 켜짐(다시 누르면 꺼짐), 길게 누르면 누르는 동안만. 실수로 켜 두는 게 걱정이면 '누르는 동안'"
          />
        )}
        {canPgm() && (
          <div className="cs-choice">
            <button
              className="cs-settings-close"
              style={{ width: '100%' }}
              onClick={() => {
                onClose();
                openPgmSettings();
              }}
            >
              PGM 영상 소스 설정 (NDI®)
            </button>
            <div className="cs-choice-help">위쪽 [PGM] 버튼으로 OBS 등의 NDI® 영상을 띄웁니다. NDI® is a registered trademark of Vizrt NDI AB · ndi.video</div>
          </div>
        )}
        <button className="cs-settings-close" onClick={onClose}>
          닫기
        </button>
      </div>
    </div>
  );
}

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  help,
}: {
  label: string;
  value: T;
  options: Array<[T, string]>;
  onChange: (v: T) => void;
  help?: string;
}) {
  return (
    <div className="cs-choice">
      <div className="cs-choice-label">{label}</div>
      <div className="cs-choice-row">
        {options.map(([v, text]) => (
          <button key={v} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>
            {text}
          </button>
        ))}
      </div>
      {help && <div className="cs-choice-help">{help}</div>}
    </div>
  );
}

function AfterNote({ note }: { note: string }) {
  const n = parseNote(note);
  return n.important ? <span className="cs-after-important">⚠ {n.text}</span> : <span>{n.text}</span>;
}

/** 0 = 흰색 → 0.5 = 노랑 → 1 = 주황. 빨강은 ON AIR 전용이라 쓰지 않는다 */
function urgencyColor(u: number): string {
  const lerp = (a: number[], b: number[], t: number) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  const white = [255, 255, 255];
  const yellow = [250, 204, 21];
  const orange = [255, 140, 26];
  const c = u <= 0.5 ? lerp(white, yellow, u / 0.5) : lerp(yellow, orange, (u - 0.5) / 0.5);
  return `rgb(${c.join(',')})`;
}

function etaText(u: UpcomingCue): string {
  if (u.etaMs == null) return u.cuesAway === 1 ? '바로 다음 큐' : `큐 ${u.cuesAway}개 후`;
  return u.exact ? `${formatClock(u.etaMs)} 후` : `≈ ${formatClock(u.etaMs)}+ 후`;
}

function wakeLabel(mode: ReturnType<typeof useWakeLock>['mode']) {
  switch (mode) {
    case 'wakelock':
      return '화면 유지 ON';
    case 'video':
      return '화면 유지 ON(호환)';
    case 'unsupported':
      return '화면 유지 불가 — 자동 잠금 해제 필요';
    default:
      return '';
  }
}
