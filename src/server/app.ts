// Fastify 앱 조립: REST API + WebSocket + (빌드된) 웹 정적 파일
import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, networkInterfaces } from 'node:os';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError, type ZodType } from 'zod';
import { commandSchema, formatZodError, parseImport, serviceInputSchema, toExportFile } from '../shared/schema';
import { APP_NAME, APP_VERSION } from '../shared/version';
import type { DeviceManager } from './devices/manager';
import { listSerialPorts } from './devices/serial';
import { createAccessPolicy, type AccessPolicy } from './access';
import { ConflictError, type ServiceRepo } from './repo';
import { LOG_NAME, listRunLogs } from './runLog';
import type { ShowRuntime } from './runtime';
import { registerContiRoutes } from './contiRules';
import { registerStagePlotRoutes, StagePlotStore } from './stagePlots';
import { registerTallyRoutes } from './tallyFeed';
import { attachWebSocket } from './ws';
import { INTERCOM_OPEN_POSTS, registerIntercomRoutes, type IntercomHub } from './intercom';
import { registerUpdateRoutes, type Updater } from './updater';

export interface AppDeps {
  repo: ServiceRepo;
  runtime: ShowRuntime;
  /** 장비 연결 화면 API. 없으면 /api/devices 미제공 (테스트) */
  devices?: DeviceManager;
  /** 안드로이드 앱 APK 경로. 파일이 있으면 /app 으로 내려받기 제공 */
  apkPath?: string;
  /** vite build 결과물 경로. 존재하면 정적 서빙 + SPA fallback */
  webDir?: string;
  /** true = 전체 요청 로그, { level } = 지정 수준 이상만 */
  logger?: boolean | { level: string };
  /** 지정 시 HTTPS 로 서비스 (폰에서 Wake Lock API 사용 가능) */
  https?: { key: Buffer; cert: Buffer };
  /** 제어 권한 (기본: 이 PC 에서만 + CAMCUE_PIN) */
  access?: AccessPolicy;
  /** 진행 기록(CSV) 폴더. 있으면 /api/logs 로 내려받기 제공 */
  logDir?: string;
  /** 카메라 배치도 저장 폴더. 있으면 /api/stageplots 제공 */
  stagePlotDir?: string;
  /** 콘티 카메라 규칙 파일. 있으면 /api/conti/rules 제공 */
  contiRulesPath?: string;
  /** 인터컴 중계. 있으면 /api/intercom · /ws/intercom 제공 (UDP 는 호출 측이 listen 후 start) */
  intercom?: IntercomHub;
  /** 자동 업데이트. 있으면 /api/update 제공 */
  updater?: Updater;
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

function parse<T>(schema: ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) throw new HttpError(400, formatZodError(r.error));
  return r.data;
}

export async function buildApp({
  repo,
  runtime,
  devices,
  apkPath,
  webDir,
  logger = false,
  https,
  access = createAccessPolicy(process.env.CAMCUE_PIN),
  logDir,
  stagePlotDir,
  contiRulesPath,
  intercom,
  updater,
}: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger, bodyLimit: 5 * 1024 * 1024, ...(https ? { https } : {}) }) as unknown as FastifyInstance;
  const apkAvailable = () => !!apkPath && existsSync(apkPath);
  const pinOf = (req: { headers: Record<string, string | string[] | undefined> }) => {
    const v = req.headers['x-camcue-pin'];
    return typeof v === 'string' ? decodeURIComponent(v) : undefined;
  };

  // 바꾸는 요청(GO·저장·삭제·장비 설정 등)은 제어 권한이 있어야 한다. 읽기(GET)는 누구나
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || !req.url.startsWith('/api/')) return;
    // 인터컴 참여·퇴장은 카메라맨 폰(앱)이 PIN 없이 한다
    if (INTERCOM_OPEN_POSTS.has(req.url.split('?')[0])) return;
    if (access.canControl(req.socket.remoteAddress, pinOf(req))) return;
    return reply.status(403).send({ error: access.denyReason(), code: 'PIN_REQUIRED' });
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.statusCode).send({ error: err.message });
    if (err instanceof ConflictError) return reply.status(409).send({ error: err.message });
    if (err instanceof ZodError) return reply.status(400).send({ error: formatZodError(err) });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: (err as Error).message });
    app.log.error(err);
    return reply.status(500).send({ error: '서버 오류' });
  });

  // 접속하면 서버 버전·앱 설치 파일 여부를 알려 줌 → 웹 화면이 업데이트 뒤 새로고침, 폰 앱이 앱 업데이트 판단
  const ws = attachWebSocket(app.server, runtime, access, intercom, () => ({ version: APP_VERSION, apk: apkAvailable() }));
  app.addHook('onClose', async () => ws.close());
  if (intercom) {
    registerIntercomRoutes(app, intercom);
    const detach = intercom.attach(app.server);
    app.addHook('onClose', async () => detach());
  }

  // ── 상태 ──
  // app/name: 폰 앱이 네트워크 스캔으로 CamCue 서버를 알아보는 데 사용
  app.get('/api/health', async () => ({ ok: true, app: APP_NAME, name: hostname(), version: APP_VERSION, wsClients: ws.clientCount() }));
  app.get('/api/atem', async () => runtime.snapshot().atem);
  // 탈리 램프 기기(M5StickC Plus 등)용: 카메라 한 대 상태만 가볍게
  registerTallyRoutes(app, runtime);
  if (stagePlotDir) registerStagePlotRoutes(app, new StagePlotStore(stagePlotDir));
  if (updater) registerUpdateRoutes(app, updater);
  if (contiRulesPath) registerContiRoutes(app, contiRulesPath);

  /** 폰 접속용 LAN 주소. 포트는 요청 Host 헤더 기준(개발 모드 Vite 5173 / 운영 38080 모두 대응) */
  app.get('/api/info', async (req) => {
    const port = (req.headers.host ?? '').split(':')[1] ?? '80';
    const lanUrls = Object.values(networkInterfaces())
      .flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => `http://${i!.address}${port === '80' ? '' : `:${port}`}`);
    return { lanUrls, apk: apkAvailable(), canControl: access.canControl(req.socket.remoteAddress, pinOf(req)), pinEnabled: access.pinEnabled };
  });

  // ── 안드로이드 앱 내려받기 ──
  const sendApk = async (_req: unknown, reply: import('fastify').FastifyReply) => {
    if (!apkAvailable()) throw new HttpError(404, '이 버전에는 안드로이드 앱 설치 파일이 들어 있지 않습니다');
    return reply
      .header('content-type', 'application/vnd.android.package-archive')
      .header('content-length', statSync(apkPath!).size)
      .header('content-disposition', `attachment; filename="CamCue-v${APP_VERSION}.apk"`)
      .send(createReadStream(apkPath!));
  };
  app.get('/app', sendApk);
  app.get('/app/camcue.apk', sendApk);

  // ── 행사(큐시트) CRUD ──
  app.get('/api/services', async () => repo.list());

  app.post('/api/services', async (req, reply) => {
    const input = parse(serviceInputSchema, { acts: [], ...(req.body as object) });
    return reply.status(201).send(await repo.create(input));
  });

  app.get<{ Params: { id: string } }>('/api/services/:id', async (req) => {
    const service = await repo.get(req.params.id);
    if (!service) throw new HttpError(404, '행사를 찾을 수 없습니다');
    return service;
  });

  app.put<{ Params: { id: string } }>('/api/services/:id', async (req) => {
    const input = parse(serviceInputSchema, req.body);
    const base = req.headers['x-camcue-base'];
    const saved = await repo.save(req.params.id, input, typeof base === 'string' && base ? base : undefined);
    if (!saved) throw new HttpError(404, '행사를 찾을 수 없습니다');
    runtime.updateService(saved);
    return saved;
  });

  /** 행사 복제 (매주 같은 순서의 예배 큐시트를 이어서 쓰기) */
  app.post<{ Params: { id: string } }>('/api/services/:id/duplicate', async (req, reply) => {
    const src = await repo.get(req.params.id);
    if (!src) throw new HttpError(404, '행사를 찾을 수 없습니다');
    const b = (req.body ?? {}) as { title?: unknown; date?: unknown };
    const input = parse(serviceInputSchema, {
      ...toExportFile(src).service,
      title: typeof b.title === 'string' && b.title.trim() ? b.title : `${src.title} (복사)`,
      date: typeof b.date === 'string' && b.date ? b.date : src.date,
    });
    return reply.status(201).send(await repo.create(input));
  });

  app.delete<{ Params: { id: string } }>('/api/services/:id', async (req, reply) => {
    if (!(await repo.remove(req.params.id))) throw new HttpError(404, '행사를 찾을 수 없습니다');
    runtime.unloadIf(req.params.id);
    return reply.status(204).send();
  });

  app.get<{ Params: { id: string } }>('/api/services/:id/export', async (req, reply) => {
    const service = await repo.get(req.params.id);
    if (!service) throw new HttpError(404, '행사를 찾을 수 없습니다');
    const name = `${service.date ?? 'service'}-${service.title}`.replace(/[^\p{L}\p{N}_-]+/gu, '_');
    return reply
      .header('content-disposition', `attachment; filename="service.json"; filename*=UTF-8''${encodeURIComponent(name)}.json`)
      .send(toExportFile(service));
  });

  app.post('/api/import', async (req, reply) => {
    let input;
    try {
      input = parseImport(req.body);
    } catch (err) {
      if (err instanceof ZodError) throw new HttpError(400, `가져오기 실패: ${formatZodError(err)}`);
      throw err;
    }
    return reply.status(201).send(await repo.create(input));
  });

  // ── 라이브 진행 ──
  app.get('/api/show', async () => ({ service: runtime.service, ...runtime.snapshot() }));

  app.post('/api/show/load', async (req) => {
    const { serviceId, restart } = (req.body ?? {}) as { serviceId?: unknown; restart?: unknown };
    if (typeof serviceId !== 'string') throw new HttpError(400, 'serviceId 가 필요합니다');
    const service = await repo.get(serviceId);
    if (!service) throw new HttpError(404, '행사를 찾을 수 없습니다');
    // 이미 라이브 중인 행사를 다시 열면 진행 위치를 지우지 않는다 (처음부터는 restart: true 또는 디렉터의 RESET)
    if (runtime.service?.id === serviceId && restart !== true) runtime.updateService(service);
    else runtime.load(service);
    return runtime.snapshot();
  });

  /** 큐별 실제 걸린 시간(초) — 에디터의 [측정값으로 길이 채우기] */
  app.get('/api/show/measured', async () => runtime.measuredDurations());

  // ── 진행 기록 (CSV) ──
  app.get('/api/logs', async () => (logDir ? listRunLogs(logDir) : []));
  app.get<{ Params: { name: string } }>('/api/logs/:name', async (req, reply) => {
    const { name } = req.params;
    if (!logDir || !LOG_NAME.test(name) || !existsSync(join(logDir, name))) throw new HttpError(404, '기록이 없습니다');
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${name}"`)
      .send(createReadStream(join(logDir, name)));
  });

  /** HTTP 명령 (Bitfocus Companion / Stream Deck 등 외부 컨트롤러 연동용) */
  app.post('/api/show/command', async (req) => {
    runtime.command(parse(commandSchema, req.body));
    return runtime.snapshot();
  });

  // ── 장비 연결 (스위처 · GPI · RS-422 시험) ──
  if (devices) registerDeviceRoutes(app, devices, runtime);

  // ── 웹 (운영 모드) ──
  if (webDir && existsSync(webDir)) {
    await app.register(fastifyStatic, { root: webDir });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html');
      return reply.status(404).send({ error: 'Not Found' });
    });
  }

  return app;
}

function registerDeviceRoutes(app: FastifyInstance, devices: DeviceManager, runtime: ShowRuntime) {
  const body = (req: { body: unknown }) => (req.body ?? {}) as Record<string, unknown>;
  const intField = (b: Record<string, unknown>, key: string, min: number, max: number) => {
    const n = b[key];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${key}: ${min}~${max} 정수가 필요합니다`);
    return n;
  };
  const wrap = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, (err as Error).message);
    }
    return devices.snapshot(runtime.tally());
  };

  app.get('/api/devices', async () => devices.snapshot(runtime.tally()));

  app.put('/api/devices/settings', async (req) => wrap(() => devices.apply(body(req) as Record<string, string>)));

  app.get('/api/devices/serial-ports', async () => {
    try {
      return { ports: await listSerialPorts() };
    } catch (err) {
      throw new HttpError(500, `COM 포트 목록을 읽지 못했습니다: ${(err as Error).message}`);
    }
  });

  app.get<{ Querystring: { after?: string } }>('/api/devices/serial-log', async (req) => ({
    entries: devices.logAfter(Number(req.query.after) || 0),
  }));

  app.post('/api/devices/serial/send', async (req) => {
    const hex = body(req).hex;
    if (typeof hex !== 'string') throw new HttpError(400, 'hex 가 필요합니다');
    return wrap(() => devices.sendSerial(hex));
  });

  app.post('/api/devices/test-take', async (req) => {
    const camera = intField(body(req), 'camera', 1, 8);
    return wrap(() => devices.testTake(camera));
  });

  app.post('/api/devices/gpi/pulse', async (req) => {
    const channel = intField(body(req), 'channel', 1, 64);
    return wrap(() => devices.pulse(channel));
  });

  app.post('/api/devices/gpi/mock-input', async (req) => {
    const b = body(req);
    const channel = intField(b, 'channel', 1, 64);
    if (typeof b.on !== 'boolean') throw new HttpError(400, 'on: true/false 가 필요합니다');
    return wrap(async () => devices.setMockInput(channel, b.on as boolean));
  });
}
