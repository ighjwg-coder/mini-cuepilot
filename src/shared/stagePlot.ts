// 카메라 배치도: 무대 도면(프리셋 또는 올린 그림) 위에 CAM1~8 위치·방향·화각을 놓는다.
// 나중에 AI 콘티(리허설 분석)가 "어느 카메라가 어느 구역을 볼 수 있는지" 판단할 때 이 값을 쓴다.
// 좌표는 도면 단위: 가로 0~PLOT_WIDTH(1000), 세로 0~height. 각도 0 = 도면 위쪽(무대 방향), 시계 방향(+).
import { z } from 'zod';
import { MAX_CAMERA, MIN_CAMERA } from './types';

export const PLOT_WIDTH = 1000;
export const DEFAULT_PLOT_HEIGHT = 700;

/** 렌즈 화각 (도면에 부채꼴로 그리는 각도, 대략값) */
export const LENSES = {
  wide: { label: '광각', fov: 70 },
  normal: { label: '표준', fov: 40 },
  tele: { label: '망원', fov: 15 },
} as const;
export type Lens = keyof typeof LENSES;
export const LENS_KEYS = Object.keys(LENSES) as Lens[];

export const ZONE_KINDS = {
  stage: '무대',
  screen: '중앙 스크린',
  pulpit: '강대상',
  choir: '성가대석',
  custom: '구역',
} as const;
export type ZoneKind = keyof typeof ZONE_KINDS;
export const ZONE_KIND_KEYS = Object.keys(ZONE_KINDS) as ZoneKind[];

export interface StageZone {
  id: string;
  kind: ZoneKind;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlotCamera {
  camera: number;
  x: number;
  y: number;
  /** 0 = 위쪽(무대), 시계 방향 + (도) */
  angle: number;
  lens: Lens;
  note: string;
}

export type PlotBackground = { kind: 'preset' } | { kind: 'image'; dataUrl: string };

export interface StagePlot {
  id: string;
  name: string;
  /** 도면 세로 길이 (가로는 PLOT_WIDTH 고정) */
  height: number;
  background: PlotBackground;
  zones: StageZone[];
  cameras: PlotCamera[];
  updatedAt: string;
}

export interface StagePlotSummary {
  id: string;
  name: string;
  cameraCount: number;
  updatedAt: string;
}

/** 기본 예배당 프리셋: 무대 + 중앙 스크린 + 강대상 + 성가대석 (자세한 도면은 사용자가 나중에 올림) */
export function presetZones(): StageZone[] {
  return [
    { id: 'stage', kind: 'stage', label: ZONE_KINDS.stage, x: 100, y: 40, w: 800, h: 320 },
    { id: 'screen', kind: 'screen', label: ZONE_KINDS.screen, x: 380, y: 52, w: 240, h: 22 },
    { id: 'pulpit', kind: 'pulpit', label: ZONE_KINDS.pulpit, x: 455, y: 250, w: 90, h: 55 },
    { id: 'choir', kind: 'choir', label: ZONE_KINDS.choir, x: 640, y: 100, w: 230, h: 150 },
  ];
}

export function emptyPlot(name: string): Omit<StagePlot, 'id' | 'updatedAt'> {
  return { name, height: DEFAULT_PLOT_HEIGHT, background: { kind: 'preset' }, zones: presetZones(), cameras: [] };
}

/** 도면 그림(data URL) 최대 길이 — 요청 한도(5MB) 안에 들어가도록 */
export const MAX_IMAGE_DATA_URL = 4_000_000;

const coord = z.number().finite().min(-200).max(2200);

const zoneSchema = z.object({
  id: z.string().trim().min(1).max(40),
  kind: z.enum(ZONE_KIND_KEYS),
  label: z.string().trim().min(1).max(30),
  x: coord,
  y: coord,
  w: z.number().finite().min(5).max(2000),
  h: z.number().finite().min(5).max(2000),
});

const cameraSchema = z.object({
  camera: z.number().int().min(MIN_CAMERA).max(MAX_CAMERA),
  x: coord,
  y: coord,
  angle: z
    .number()
    .finite()
    .transform((a) => ((Math.round(a) % 360) + 360) % 360),
  lens: z.enum(LENS_KEYS),
  note: z.string().trim().max(100).optional().default(''),
});

export const stagePlotInputSchema = z.object({
  name: z.string().trim().min(1, '배치도 이름을 입력해 주세요').max(40),
  height: z.number().int().min(200).max(2000).optional().default(DEFAULT_PLOT_HEIGHT),
  background: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('preset') }),
      z.object({
        kind: z.literal('image'),
        dataUrl: z
          .string()
          .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/, '도면 그림은 PNG·JPG·WEBP 만 됩니다')
          .max(MAX_IMAGE_DATA_URL, '도면 그림이 너무 큽니다 (작게 줄여서 다시 올려 주세요)'),
      }),
    ])
    .optional()
    .default({ kind: 'preset' }),
  zones: z.array(zoneSchema).max(40).optional().default([]),
  cameras: z
    .array(cameraSchema)
    .max(MAX_CAMERA)
    .optional()
    .default([])
    .refine((cams) => new Set(cams.map((c) => c.camera)).size === cams.length, '같은 카메라 번호가 두 번 놓였습니다'),
});
export type StagePlotInput = z.input<typeof stagePlotInputSchema>;
export type StagePlotData = z.output<typeof stagePlotInputSchema>;
