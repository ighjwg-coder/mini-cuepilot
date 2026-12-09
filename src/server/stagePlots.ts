// 카메라 배치도 저장소: 데이터 폴더의 stageplots/<id>.json
// DB(Prisma) 스키마를 바꾸면 이미 설치된 PC 의 DB 를 옮겨야 해서, 배치도는 파일로 따로 둔다.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { formatZodError } from '../shared/schema';
import { stagePlotInputSchema, type StagePlot, type StagePlotSummary } from '../shared/stagePlot';

const ID_PATTERN = /^[0-9a-f-]{36}$/;

export class StagePlotStore {
  constructor(private readonly dir: string) {}

  private file(id: string) {
    return join(this.dir, `${id}.json`);
  }

  private read(id: string): StagePlot | null {
    if (!ID_PATTERN.test(id) || !existsSync(this.file(id))) return null;
    try {
      return JSON.parse(readFileSync(this.file(id), 'utf8')) as StagePlot;
    } catch {
      return null; // 깨진 파일은 목록에서 뺀다
    }
  }

  private write(plot: StagePlot) {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file(plot.id)}.tmp`;
    writeFileSync(tmp, JSON.stringify(plot), 'utf8');
    renameSync(tmp, this.file(plot.id));
  }

  list(): StagePlotSummary[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => this.read(f.slice(0, -5)))
      .filter((p): p is StagePlot => p !== null)
      .map((p) => ({ id: p.id, name: p.name, cameraCount: p.cameras.length, updatedAt: p.updatedAt }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): StagePlot | null {
    return this.read(id);
  }

  create(input: unknown): StagePlot {
    const data = stagePlotInputSchema.parse(input);
    const plot: StagePlot = { id: randomUUID(), ...data, updatedAt: new Date().toISOString() };
    this.write(plot);
    return plot;
  }

  save(id: string, input: unknown): StagePlot | null {
    if (!this.read(id)) return null;
    const data = stagePlotInputSchema.parse(input);
    const plot: StagePlot = { id, ...data, updatedAt: new Date().toISOString() };
    this.write(plot);
    return plot;
  }

  delete(id: string): boolean {
    if (!this.read(id)) return false;
    rmSync(this.file(id));
    return true;
  }
}

export function registerStagePlotRoutes(app: FastifyInstance, store: StagePlotStore) {
  const notFound = { error: '배치도를 찾을 수 없습니다' };
  const check = (input: unknown) => {
    const r = stagePlotInputSchema.safeParse(input);
    return r.success ? null : { error: formatZodError(r.error) };
  };

  app.get('/api/stageplots', async () => store.list());

  app.get<{ Params: { id: string } }>('/api/stageplots/:id', async (req, reply) => {
    const plot = store.get(req.params.id);
    return plot ?? reply.status(404).send(notFound);
  });

  app.post('/api/stageplots', async (req, reply) => {
    const bad = check(req.body);
    if (bad) return reply.status(400).send(bad);
    return reply.status(201).send(store.create(req.body));
  });

  app.put<{ Params: { id: string } }>('/api/stageplots/:id', async (req, reply) => {
    const bad = check(req.body);
    if (bad) return reply.status(400).send(bad);
    const plot = store.save(req.params.id, req.body);
    return plot ?? reply.status(404).send(notFound);
  });

  app.delete<{ Params: { id: string } }>('/api/stageplots/:id', async (req, reply) => {
    if (!store.delete(req.params.id)) return reply.status(404).send(notFound);
    return reply.status(204).send();
  });
}
