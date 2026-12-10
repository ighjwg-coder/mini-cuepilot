// WebSocket 허브: /ws 경로. 런타임 상태를 모든 클라이언트에 브로드캐스트하고 디렉터 명령을 받는다.
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { MAX_CAMERA, MIN_CAMERA } from '../shared/types';
import type { ClientRole, ConnectedClient, ServerMessage } from '../shared/protocol';
import { commandSchema } from '../shared/schema';
import { OPEN_ACCESS, type AccessPolicy } from './access';
import type { ShowRuntime } from './runtime';
import type { IntercomHub } from './intercom';
import type { IntercomStatus } from '../shared/intercom';

const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    role: z.enum(['director', 'cam', 'editor', 'viewer']),
    camera: z.number().int().min(MIN_CAMERA).max(MAX_CAMERA).optional(),
    pin: z.string().max(64).optional(),
    // 0.1.8~: 폰 앱·화면 버전 (디렉터·홈 화면에 표시). 이상한 값은 버림
    app: z.string().max(32).optional().catch(undefined),
    web: z.string().max(32).optional().catch(undefined),
  }),
  z.object({ type: z.literal('ping'), t: z.number() }),
]);

interface ClientInfo extends ConnectedClient {
  socket: WebSocket;
  remote: string | undefined;
}

/** 화면에 표시할 버전 문자열만 (숫자·점·영문·하이픈) */
function cleanVersion(v: string | undefined): string | null {
  const t = v?.trim();
  return t && /^[0-9A-Za-z.+-]{1,32}$/.test(t) ? t : null;
}

/** 명령(GO/BACK/HOLD...)을 보낼 수 있는 역할 */
const COMMAND_ROLES: ReadonlySet<ClientRole> = new Set(['director']);

/**
 * intercom: 있으면 인터컴 참여자·말하는 사람 상태도 모든 화면에 알린다 (카메라맨 폰 인터컴 표시용)
 * serverInfo: 있으면 접속 직후 서버 버전·앱 설치 파일 여부를 보낸다 (업데이트 뒤 새로고침·앱 업데이트 안내)
 */
export function attachWebSocket(
  server: Server,
  runtime: ShowRuntime,
  access: AccessPolicy = OPEN_ACCESS,
  intercom?: IntercomHub,
  serverInfo?: () => { version: string; apk: boolean },
) {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Map<WebSocket, ClientInfo>();
  let seq = 0;

  const send = (socket: WebSocket, msg: ServerMessage) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
  };
  const broadcast = (msg: ServerMessage) => {
    const data = JSON.stringify(msg);
    for (const socket of clients.keys()) if (socket.readyState === WebSocket.OPEN) socket.send(data);
  };
  const broadcastClients = () =>
    broadcast({ type: 'clients', clients: [...clients.values()].map(({ id, role, camera, app, web }) => ({ id, role, camera, app, web })) });

  const onState = (snapshot: ReturnType<ShowRuntime['snapshot']>) => broadcast({ type: 'state', ...snapshot });
  const onService = (service: ShowRuntime['service']) => broadcast({ type: 'service', service });
  runtime.on('state', onState);
  runtime.on('service', onService);
  const onIntercom = (status: IntercomStatus) => broadcast({ type: 'intercom', ...status });
  intercom?.on('status', onIntercom);

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/ws') return; // 다른 업그레이드(Vite HMR 등)는 건드리지 않음
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };
  server.on('upgrade', onUpgrade);

  wss.on('connection', (socket, req: IncomingMessage) => {
    const info: ClientInfo = { id: ++seq, role: 'viewer', camera: null, app: null, web: null, socket, remote: req.socket.remoteAddress };
    clients.set(socket, info);
    if (serverInfo) send(socket, { type: 'server', ...serverInfo() });
    send(socket, { type: 'service', service: runtime.service });
    send(socket, { type: 'state', ...runtime.snapshot() });
    if (intercom) send(socket, { type: 'intercom', ...intercom.status() });
    broadcastClients();

    socket.on('message', (raw) => {
      let json: unknown;
      try {
        json = JSON.parse(raw.toString());
      } catch {
        return send(socket, { type: 'error', message: 'JSON 형식이 아닙니다' });
      }
      const type = (json as { type?: unknown })?.type;
      if (type === 'command') {
        if (!COMMAND_ROLES.has(info.role)) return send(socket, { type: 'error', message: '디렉터만 명령을 보낼 수 있습니다' });
        const cmd = commandSchema.safeParse(json);
        if (!cmd.success) return send(socket, { type: 'error', message: '잘못된 명령' });
        return runtime.command(cmd.data);
      }
      const msg = clientMessageSchema.safeParse(json);
      if (!msg.success) return send(socket, { type: 'error', message: '알 수 없는 메시지' });
      if (msg.data.type === 'ping') {
        return send(socket, { type: 'pong', t: msg.data.t, serverTime: Date.now() });
      }
      if (msg.data.type === 'hello') {
        // 디렉터(진행 명령) 역할은 권한이 있을 때만. 없으면 보기 전용으로 붙인다
        const wantsControl = COMMAND_ROLES.has(msg.data.role);
        const allowed = !wantsControl || access.canControl(info.remote, msg.data.pin);
        info.role = allowed ? msg.data.role : 'viewer';
        info.camera = msg.data.role === 'cam' ? (msg.data.camera ?? null) : null;
        info.app = cleanVersion(msg.data.app);
        info.web = cleanVersion(msg.data.web);
        if (wantsControl) send(socket, { type: 'access', canControl: allowed, reason: allowed ? null : access.denyReason() });
        broadcastClients();
      }
    });

    socket.on('close', () => {
      clients.delete(socket);
      broadcastClients();
    });
  });

  // 끊긴 연결 정리 (폰 화면 잠금/와이파이 전환 대비)
  const alive = new WeakSet<WebSocket>();
  wss.on('connection', (socket) => {
    alive.add(socket);
    socket.on('pong', () => alive.add(socket));
  });
  const heartbeat = setInterval(() => {
    for (const socket of clients.keys()) {
      if (!alive.has(socket)) {
        socket.terminate();
        continue;
      }
      alive.delete(socket);
      socket.ping();
    }
  }, 15_000);

  return {
    clientCount: () => clients.size,
    close: async () => {
      clearInterval(heartbeat);
      runtime.off('state', onState);
      runtime.off('service', onService);
      intercom?.off('status', onIntercom);
      server.off('upgrade', onUpgrade);
      for (const socket of clients.keys()) socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
