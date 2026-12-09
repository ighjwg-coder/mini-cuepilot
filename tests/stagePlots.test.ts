// 카메라 배치도: 입력 검증 · 파일 저장소 · HTTP
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyPlot, presetZones, stagePlotInputSchema } from '../src/shared/stagePlot';
import { registerStagePlotRoutes, StagePlotStore } from '../src/server/stagePlots';

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'camcue-plot-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const cam = (camera: number, extra: object = {}) => ({ camera, x: 500, y: 600, angle: 0, lens: 'normal', ...extra });

describe('배치도 · 입력 검증', () => {
  it('기본 프리셋: 무대 · 중앙 스크린 · 강대상 · 성가대석', () => {
    expect(presetZones().map((z) => z.kind)).toEqual(['stage', 'screen', 'pulpit', 'choir']);
    const parsed = stagePlotInputSchema.parse(emptyPlot('본당'));
    expect(parsed).toMatchObject({ name: '본당', height: 700, background: { kind: 'preset' }, cameras: [] });
  });

  it('각도는 0~359 로 맞추고, 같은 카메라 번호 두 번은 거부', () => {
    const ok = stagePlotInputSchema.parse({ name: 'A', cameras: [cam(1, { angle: -90 }), cam(2, { angle: 725.4 })] });
    expect(ok.cameras.map((c) => c.angle)).toEqual([270, 5]);
    expect(stagePlotInputSchema.safeParse({ name: 'A', cameras: [cam(3), cam(3)] }).success).toBe(false);
    expect(stagePlotInputSchema.safeParse({ name: 'A', cameras: [cam(9)] }).success).toBe(false);
    expect(stagePlotInputSchema.safeParse({ name: 'A', cameras: [cam(1, { lens: 'fisheye' })] }).success).toBe(false);
  });

  it('도면 그림은 이미지 data URL 만', () => {
    expect(stagePlotInputSchema.safeParse({ name: 'A', background: { kind: 'image', dataUrl: 'data:image/jpeg;base64,AAAA' } }).success).toBe(true);
    expect(stagePlotInputSchema.safeParse({ name: 'A', background: { kind: 'image', dataUrl: 'https://example.com/a.jpg' } }).success).toBe(false);
    expect(stagePlotInputSchema.safeParse({ name: 'A', background: { kind: 'image', dataUrl: 'data:text/html;base64,AAAA' } }).success).toBe(false);
  });

  it('이름이 비면 거부', () => {
    expect(stagePlotInputSchema.safeParse({ name: '  ' }).success).toBe(false);
  });
});

describe('배치도 · 파일 저장소', () => {
  it('만들기 → 목록 → 저장 → 지우기', () => {
    const store = new StagePlotStore(join(tempDir(), 'stageplots'));
    expect(store.list()).toEqual([]);
    const plot = store.create({ ...emptyPlot('본당'), cameras: [cam(1)] });
    expect(store.list()).toEqual([{ id: plot.id, name: '본당', cameraCount: 1, updatedAt: plot.updatedAt }]);

    const saved = store.save(plot.id, { ...emptyPlot('본당 (수정)'), cameras: [cam(1), cam(2, { lens: 'tele' })] });
    expect(saved).toMatchObject({ id: plot.id, name: '본당 (수정)' });
    expect(store.get(plot.id)?.cameras.map((c) => c.lens)).toEqual(['normal', 'tele']);

    expect(store.delete(plot.id)).toBe(true);
    expect(store.get(plot.id)).toBeNull();
    expect(store.delete(plot.id)).toBe(false);
  });

  it('없는 id · 경로를 벗어나는 id · 깨진 파일은 없는 것으로', () => {
    const dir = tempDir();
    const store = new StagePlotStore(dir);
    expect(store.get('../../etc/passwd')).toBeNull();
    expect(store.save('00000000-0000-0000-0000-000000000000', emptyPlot('A'))).toBeNull();
    writeFileSync(join(dir, '11111111-1111-1111-1111-111111111111.json'), '{깨짐', 'utf8');
    expect(store.list()).toEqual([]);
  });
});

describe('배치도 · HTTP', () => {
  async function serve() {
    const app = Fastify() as unknown as FastifyInstance;
    registerStagePlotRoutes(app, new StagePlotStore(tempDir()));
    await app.ready();
    return app;
  }

  it('POST → GET → PUT → DELETE', async () => {
    const app = await serve();
    const created = await app.inject({ method: 'POST', url: '/api/stageplots', payload: emptyPlot('본당') });
    expect(created.statusCode).toBe(201);
    const { id } = created.json();

    expect((await app.inject({ method: 'GET', url: '/api/stageplots' })).json()).toHaveLength(1);
    const put = await app.inject({ method: 'PUT', url: `/api/stageplots/${id}`, payload: { ...emptyPlot('본당'), cameras: [cam(4)] } });
    expect(put.json().cameras).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: `/api/stageplots/${id}` })).json().cameras[0].camera).toBe(4);

    expect((await app.inject({ method: 'DELETE', url: `/api/stageplots/${id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/api/stageplots/${id}` })).statusCode).toBe(404);
  });

  it('잘못된 입력은 400 과 이유', async () => {
    const app = await serve();
    const bad = await app.inject({ method: 'POST', url: '/api/stageplots', payload: { name: 'A', cameras: [cam(2), cam(2)] } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('같은 카메라 번호');
  });
});
