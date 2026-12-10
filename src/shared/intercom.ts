// 인터컴 (Wi-Fi 파티라인) — 서버 · 웹(방송실 PC) · 안드로이드 앱이 함께 쓰는 약속.
//
// 소리: PCM 16bit 리틀 엔디언 · 16 kHz · 모노 · 한 패킷 20ms(320 샘플, 640 바이트)
// 서버는 소리를 섞지 않고 보낸 사람을 뺀 전원에게 그대로 나눠 준다. 지연 흡수(지터 버퍼)·섞기는 받는 쪽에서.
//
// 패킷 (UDP · WebSocket 바이너리 공통) = 12바이트 머리 + 소리
//   0-1   'C' 'I'
//   2     버전 (1)
//   3     종류: 1 소리 · 2 핑(앱→서버) · 3 퐁(서버→앱) · 4 다시 참여 요청(서버→앱: 모르는 토큰)
//   4-7   앱→서버: 참여 토큰 / 서버→받는 쪽: 보낸 사람 번호(참여자 id)
//   8-9   일련번호 (보내는 쪽마다 0~65535 반복)
//   10-11 아래 8비트 — 보내는 쪽→서버: 대상 (0 = 전체, 1~8 = 그 카메라만, 255 = 방송실만)
//                      서버→받는 쪽: 표시 (1 = 나에게만 온 개별 호출)
//         0x100 — 말 시작 표시: 말하기를 새로 시작한 첫 조각 (받는 쪽이 지연 흡수를 새로 맞춤). 서버는 그대로 전달
// 머리의 숫자는 빅 엔디언, 소리 데이터만 리틀 엔디언.
// 안드로이드 앱(IntercomEngine.kt)도 같은 값을 쓴다 — 바꾸면 양쪽을 함께 고칠 것.

export const IC_MAGIC = [0x43, 0x49] as const;
export const IC_VERSION = 1;
export const IC_HEADER_BYTES = 12;

export const IC_AUDIO = 1;
export const IC_PING = 2;
export const IC_PONG = 3;
export const IC_REJOIN = 4;

export const IC_SAMPLE_RATE = 16_000;
export const IC_FRAME_SAMPLES = 320;
export const IC_FRAME_MS = 20;
/** 한 패킷 소리 최대 길이 (60ms) — 이보다 크면 버린다 */
export const IC_MAX_PAYLOAD = IC_FRAME_SAMPLES * 2 * 3;

/** 대상: 전체 */
export const IC_TARGET_ALL = 0;
/** 대상: 방송실만 */
export const IC_TARGET_ROOM = 255;
/** 서버→받는 쪽 표시: 나에게만 온 개별 호출 */
export const IC_FLAG_PRIVATE = 1;
/** 말 시작 표시 (양방향) */
export const IC_FLAG_START = 0x100;

/** 앱의 핑 주기 · 서버가 참여자를 정리하는 시간 */
export const IC_PING_MS = 1000;
export const IC_MEMBER_TIMEOUT_MS = 8000;

export interface IcHeader {
  type: number;
  /** 앱→서버: 토큰 / 서버→받는 쪽: 보낸 사람 id */
  key: number;
  seq: number;
  /** 보내는 쪽→서버: 대상 / 서버→받는 쪽: 표시 */
  aux: number;
}

export function encodePacket(h: IcHeader, payload?: Uint8Array): Uint8Array {
  const out = new Uint8Array(IC_HEADER_BYTES + (payload?.byteLength ?? 0));
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = IC_MAGIC[0];
  out[1] = IC_MAGIC[1];
  out[2] = IC_VERSION;
  out[3] = h.type;
  dv.setUint32(4, h.key >>> 0);
  dv.setUint16(8, h.seq & 0xffff);
  dv.setUint16(10, h.aux & 0xffff);
  if (payload) out.set(payload, IC_HEADER_BYTES);
  return out;
}

/** 머리 읽기. 인터컴 패킷이 아니면 null */
export function decodeHeader(buf: Uint8Array): IcHeader | null {
  if (buf.byteLength < IC_HEADER_BYTES || buf[0] !== IC_MAGIC[0] || buf[1] !== IC_MAGIC[1] || buf[2] !== IC_VERSION) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return { type: buf[3], key: dv.getUint32(4), seq: dv.getUint16(8), aux: dv.getUint16(10) };
}

/** 소리 패킷의 소리 길이가 올바른가 (짝수 바이트, 0 초과, 최대 이하) */
export function validAudioPayload(bytes: number): boolean {
  return bytes > 0 && bytes % 2 === 0 && bytes <= IC_MAX_PAYLOAD;
}

/** 일련번호 a 가 b 보다 뒤인가 (65535 → 0 넘어감 고려) */
export function seqAfter(a: number, b: number): boolean {
  const d = (a - b) & 0xffff;
  return d !== 0 && d < 0x8000;
}

export type IntercomRole = 'cam' | 'room';

export interface IntercomMember {
  id: number;
  role: IntercomRole;
  /** role = cam 일 때 카메라 번호 */
  camera: number | null;
  /** 표시 이름: "CAM 3" · "방송실" · "방송실 PC" */
  name: string;
  /** app: 안드로이드 앱(UDP) · web: 브라우저 화면(WebSocket) */
  via: 'app' | 'web';
  /** 지금 말하는 중 (최근 0.4초 안에 소리가 옴) */
  talking: boolean;
  /** 말하는 대상 (IC_TARGET_ALL · 카메라 번호 · IC_TARGET_ROOM). talking 일 때 의미 */
  target: number;
  /** 브라우저 화면: 마이크를 켰는가 (스트림덱 PTT 를 받을 수 있음) */
  mic: boolean;
}

export interface IntercomStatus {
  /** 서버 인터컴 동작 중 (UDP 를 열지 못하면 false — 앱은 참여 불가, PC 화면은 가능) */
  udp: boolean;
  members: IntercomMember[];
  /** 스트림덱(Companion) PTT 를 받는 방송실 화면의 참여자 id */
  pttPanel: number | null;
  /** 스트림덱으로 켠 말하기 상태 */
  apiPtt: { on: boolean; target: number } | null;
}

export function memberName(role: IntercomRole, camera: number | null, via: 'app' | 'web'): string {
  if (role === 'cam') return `CAM ${camera ?? '?'}`;
  return via === 'web' ? '방송실 PC' : '방송실';
}

/** 대상 표시: "전체" · "CAM 3" · "방송실" */
export function targetLabel(target: number): string {
  if (target === IC_TARGET_ALL) return '전체';
  if (target === IC_TARGET_ROOM) return '방송실';
  return `CAM ${target}`;
}

/** 웹 화면 ↔ 서버 (/ws/intercom) JSON 메시지 */
export type IntercomClientMessage =
  | { type: 'hello'; role: IntercomRole; camera?: number | null; device?: string }
  /** 마이크 사용 가능 여부 (켜면 이 화면이 스트림덱 PTT 를 받는다) */
  | { type: 'mic'; on: boolean }
  /** 스트림덱 PTT 를 이 화면으로 */
  | { type: 'claim-ptt' };

export type IntercomServerMessage =
  | { type: 'welcome'; id: number; name: string; sampleRate: number; frameSamples: number }
  /** 스트림덱 PTT: 말하기 켜기/끄기 (대상 포함) */
  | { type: 'ptt'; on: boolean; target: number }
  | { type: 'error'; message: string };
