// WebSocket 메시지 프로토콜 (서버 ↔ 클라이언트)
import type { EngineState } from './engine';
import type { Service } from './types';
import type { IntercomStatus } from './intercom';

export type ClientRole = 'director' | 'cam' | 'editor' | 'viewer';

export type ShowCommand =
  | { command: 'GO' }
  | { command: 'BACK'; silent?: boolean }
  | { command: 'HOLD'; on?: boolean }
  | { command: 'RESET' }
  /** silent = 큐 위치만 옮기고 스위처 컷은 보내지 않음 (위치 복구용) */
  | { command: 'JUMP'; actIndex: number; cueIndex: number; silent?: boolean }
  /** 리허설 모드: 큐는 진행하지만 스위처에는 아무 명령도 보내지 않음 (예배 전 송출 중 연습) */
  | { command: 'REHEARSAL'; on: boolean };

/**
 * 스위처(영상 전환 장비) 연결 상태. 이름은 v0.0.1 호환을 위해 AtemStatus 유지.
 *   disabled: 제어 안 함 / mock: 가상 ATEM / real: 실제 ATEM
 *   vmix: vMix(TCP API) / obs: OBS Studio(obs-websocket v5)
 *   ikegami: 이케가미 라우터(RS-422) / ikegami-lan: 이케가미 프레임 랜 탈리(읽기 전용) / gpi: GPI 모듈 접점 출력으로 컷
 */
export interface AtemStatus {
  mode: 'disabled' | 'mock' | 'real' | 'vmix' | 'obs' | 'ikegami' | 'ikegami-lan' | 'gpi';
  host: string | null;
  connected: boolean;
  model: string | null;
  programInput: number | null;
  previewInput: number | null;
  lastError: string | null;
  /** 탈리만 읽고 GO 해도 컷을 보내지 않음 (단순 탈리) */
  tallyOnly?: boolean;
  /**
   * 스위처가 알려 준 "지금 송출에 나가는 입력" 전부 (작은 번호부터). 디졸브 중이나 키·PIP 로 두 대가 같이 나가면 둘 다.
   * 모르는 장비(이케가미·GPI 컷)는 없음 → programInput 하나로 판단
   */
  onAirInputs?: number[];
  /** 송출 중인 카메라 외 소스 이름 ("PPT" 등). 이름까지 알려 주는 장비(이케가미 랜 탈리)만 */
  onAirLabels?: string[];
}

export interface Tally {
  program: number | null;
  preview: number | null;
  /**
   * 지금 송출에 나가고 있는 카메라 전부 (작은 번호부터).
   * 디졸브 중이나 키·PIP 로 두 대가 동시에 나갈 때 GPI 실측 탈리는 여러 대가 켜진다.
   * 그 외 기준은 program 한 대뿐이다.
   */
  onAir: number[];
  /**
   * atem: 스위처가 보고한 실제 상태 (ATEM)
   * gpi: GPI 모듈로 읽은 실제 탈리 신호
   * command: 캠큐가 보낸 전환 명령 기준 (GPI 접점 컷·이케가미 라우터 — 패널 수동 컷은 모름)
   * engine: 장비 미연결 시 큐 진행 기준 추정값
   */
  source: 'atem' | 'gpi' | 'command' | 'engine';
  /** 송출 중인 카메라 외 소스 이름 (스위처가 알려 줄 때만). 없으면 "카메라 외 소스" 로 표시 */
  onAirLabels?: string[];
}

/** 실제 탈리인가 (아니면 추정값) */
export const isRealTally = (t: Pick<Tally, 'source'> | null | undefined) => t?.source === 'atem' || t?.source === 'gpi';

/** 스위처로 보낸 명령 결과 (디렉터 화면 알림용) */
export interface CommandLogEntry {
  id: number;
  at: number;
  /** ok: 보냄 / failed: 장비 오류 / skipped: 스위처 미연결로 못 보냄 / partial: 카메라 전환은 했지만 스위처에 없는 기능(DSK·매크로)은 건너뜀 */
  result: 'ok' | 'failed' | 'skipped' | 'partial';
  label: string;
  error: string | null;
}

/** 현재 스위처로 할 수 있는 것 (에디터 경고·디렉터 표시용) */
export interface SwitcherCaps {
  /** 컷할 수 있는 카메라 번호. null = 제한 없음 */
  cameras: number[] | null;
  /** AUTO(믹스) 트랜지션. false 면 AUTO 큐도 하드 컷 */
  transition: boolean;
  macro: boolean;
  dsk: boolean;
}

export interface ShowSnapshot {
  serviceId: string | null;
  state: EngineState;
  tally: Tally;
  atem: AtemStatus;
  timecode: { running: boolean; source: string };
  serverTime: number;
  /** 최근 스위처 명령 결과 (새 것이 뒤) */
  commandLog: CommandLogEntry[];
  switcherCaps: SwitcherCaps;
  /** 리허설 모드 (컷 안 보냄, 탈리는 큐 기준) */
  rehearsal: boolean;
}

export interface ConnectedClient {
  id: number;
  role: ClientRole;
  camera: number | null;
  /** 안드로이드 앱 버전 (브라우저·0.1.7 이전 화면이면 null) */
  app: string | null;
  /** 이 화면(웹)의 버전 — 캠큐 PC 와 다르면 옛 화면 (0.1.7 이전 화면이면 null) */
  web: string | null;
}

export type ClientMessage =
  | { type: 'hello'; role: ClientRole; camera?: number; pin?: string; app?: string; web?: string }
  | ({ type: 'command' } & ShowCommand)
  | { type: 'ping'; t: number };

export type ServerMessage =
  | { type: 'service'; service: Service | null }
  | ({ type: 'state' } & ShowSnapshot)
  | { type: 'clients'; clients: ConnectedClient[] }
  | { type: 'pong'; t: number; serverTime: number }
  | { type: 'error'; message: string }
  /** hello 응답: 이 연결로 진행 명령(GO 등)을 보낼 수 있는가 */
  | { type: 'access'; canControl: boolean; reason: string | null }
  /** 인터컴 참여자·말하는 사람 (바뀔 때마다) */
  | ({ type: 'intercom' } & IntercomStatus)
  /** 접속 직후: 서버 버전 · 안드로이드 앱 설치 파일(/app) 여부. 이전 버전 화면은 모르는 메시지라 무시 */
  | { type: 'server'; version: string; apk: boolean };
