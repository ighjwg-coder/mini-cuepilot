// ATEM 어댑터 인터페이스. 실제 장비(atem-connection) / mock / disabled 가 같은 인터페이스를 구현한다.
import type { AtemAction } from '../../shared/atemAction';
import type { AtemStatus, SwitcherCaps } from '../../shared/protocol';

export interface AtemAdapter {
  status(): AtemStatus;
  /** 상태(연결, PGM/PVW) 변경 구독. 해제 함수 반환 */
  onStatus(listener: (status: AtemStatus) => void): () => void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;

  /** 입력 번호는 ATEM 입력 번호(1부터) 그대로 */
  setPreview(input: number): Promise<void>;
  cut(): Promise<void>;
  autoTransition(): Promise<void>;
  /** index 는 0부터 (atem-connection 규약) */
  runMacro(index: number): Promise<void>;
  /** keyer 는 0부터 (atem-connection 규약) */
  setDownstreamKeyOnAir(keyer: number, onAir: boolean): Promise<void>;
  /** 이 스위처로 할 수 있는 것. 없으면 전부 가능 (ATEM) */
  capabilities?(): SwitcherCaps;
  /**
   * fn 안의 명령들(PVW 지정 → 컷 등)을 다른 곳의 명령과 섞이지 않게 한 묶음으로 실행 (SwitchableAdapter).
   * 큐 진행과 장비 연결 화면의 시험 컷이 겹쳐도 PVW 지정과 컷 사이에 다른 PVW 지정이 끼지 않게 한다
   */
  exclusive?<T>(fn: () => Promise<T>): Promise<T>;
}

export const FULL_CAPS: SwitcherCaps = { cameras: null, transition: true, macro: true, dsk: true };

/** 설정 목록(cams[i] = CAM(i+1) 의 채널, 0 = 없음) → 컷 가능한 카메라 번호 */
export const camerasFrom = (channels: number[]) => channels.flatMap((ch, i) => (ch > 0 ? [i + 1] : []));

/**
 * 큐 하나의 atemAction 을 어댑터 호출로 변환.
 * cut/auto 는 해당 카메라를 PVW 에 올린 뒤 트랜지션 → PVW/PGM 상태가 항상 ATEM 표준 흐름과 일치.
 * macro/dsk 큐도 "이 카메라가 송출 중" 이어야 하므로, 송출 카메라가 다르면 먼저 컷한 뒤 실행.
 * macro/dsk 의 n 은 사람 기준 1부터 → atem-connection 은 0부터.
 * 반환: 스위처에 없는 기능(OBS·vMix 의 DSK·매크로 등)이라 카메라 전환만 하고 건너뛰었으면 그 안내 문구, 아니면 null
 */
export async function executeAtemAction(atem: AtemAdapter, camera: number, action: AtemAction): Promise<string | null> {
  const caps = atem.capabilities?.() ?? FULL_CAPS;
  switch (action.kind) {
    case 'cut':
      await atem.setPreview(camera);
      await atem.cut();
      return null;
    case 'auto':
      await atem.setPreview(camera);
      await atem.autoTransition();
      return null;
    case 'macro':
      await cutIfNeeded(atem, camera);
      if (!caps.macro) return `${switcherName(atem)} 에는 매크로가 없어 매크로 ${action.index} 은(는) 건너뜀 — 카메라 전환은 됨`;
      await atem.runMacro(action.index - 1);
      return null;
    case 'dsk':
      await cutIfNeeded(atem, camera);
      if (!caps.dsk) return `${switcherName(atem)} 에는 DSK 가 없어 DSK ${action.keyer} ${action.onAir ? '켜기' : '끄기'}는 건너뜀 — 카메라 전환은 됨`;
      await atem.setDownstreamKeyOnAir(action.keyer - 1, action.onAir);
      return null;
  }
}

function switcherName(atem: AtemAdapter): string {
  switch (atem.status().mode) {
    case 'obs':
      return 'OBS';
    case 'vmix':
      return 'vMix';
    case 'ikegami':
    case 'ikegami-lan':
      return '이케가미';
    case 'gpi':
      return 'GPI 컷';
    default:
      return '이 스위처';
  }
}

async function cutIfNeeded(atem: AtemAdapter, camera: number) {
  if (atem.status().programInput === camera) return;
  await atem.setPreview(camera);
  await atem.cut();
}

/**
 * 단순 탈리: 안쪽 어댑터로 연결·상태(PGM/PVW)만 읽고, 전환·매크로 명령은 보내지 않는다.
 * GO 해도 스위처는 그대로 → 운영자가 직접 컷하고 캠큐는 카메라맨 폰에 탈리만 보여 준다.
 */
export class TallyOnlyAdapter implements AtemAdapter {
  constructor(private readonly inner: AtemAdapter) {}
  status(): AtemStatus {
    return { ...this.inner.status(), tallyOnly: true };
  }
  onStatus(listener: (status: AtemStatus) => void): () => void {
    return this.inner.onStatus(() => listener(this.status()));
  }
  connect() {
    return this.inner.connect();
  }
  disconnect() {
    return this.inner.disconnect();
  }
  capabilities() {
    return this.inner.capabilities?.() ?? FULL_CAPS;
  }
  async setPreview() {}
  async cut() {}
  async autoTransition() {}
  async runMacro() {}
  async setDownstreamKeyOnAir() {}
}

/** ATEM_HOST 미설정 시: 아무 것도 하지 않고 상태만 'disabled' 로 보고 */
export class DisabledAtemAdapter implements AtemAdapter {
  status(): AtemStatus {
    return { mode: 'disabled', host: null, connected: false, model: null, programInput: null, previewInput: null, lastError: null };
  }
  onStatus(): () => void {
    return () => {};
  }
  async connect() {}
  async disconnect() {}
  async setPreview() {}
  async cut() {}
  async autoTransition() {}
  async runMacro() {}
  async setDownstreamKeyOnAir() {}
}
