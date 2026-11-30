// Durable Object "ControlRoom": mot phong (1 TV + toi da 4 dien thoai) cua relay mu. Dung WebSocket Hibernation (khong tinh tien khi nhan roi).
// Logic nam o core.ts (RoomCore, kiem thu khong can Cloudflare). Trang thai phong: storage cua DO. Goi/thu hoi/hien dien: D1 `control_rooms` (policy.ts).
// CHUA chay that tren Cloudflare tu moi truong phat trien: chi kiem tsc voi tsconfig.workers.json + test RoomCore.
import { DurableObject } from 'cloudflare:workers';
import type { D1Database } from '@cloudflare/workers-types';
import { RoomCore, type Att, type RoomStore, type Sock } from './core.js';
import { OpenPolicy, SqlRoomPolicy, type RoomPolicy, type SqlLike } from './policy.js';
import { AUTH_TIMEOUT_MS, ROOM_RE, type Role } from './protocol.js';

export interface ControlEnv { DB_CORE?: D1Database; CONTROL_MODE?: string }

export const CONTROL_PATH = /^\/v1\/control\/room\/([^/]+)\/?$/;

const wrapCache = new WeakMap<object, Sock>();
function wrap(ws: WebSocket): Sock {
  let s = wrapCache.get(ws);
  if (!s) {
    s = {
      send: (d) => ws.send(d as string | ArrayBuffer),
      close: (c, r) => ws.close(c, r),
      att: () => ws.deserializeAttachment() as Att,
      setAtt: (a) => ws.serializeAttachment(a),
    };
    wrapCache.set(ws, s);
  }
  return s;
}

function d1Sql(db: D1Database): SqlLike {
  return {
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> { return ((await db.prepare(sql).bind(...params).all<T>()).results ?? []) as T[]; },
    async run(sql: string, params: unknown[] = []): Promise<unknown> { return db.prepare(sql).bind(...params).run(); },
  };
}

export class ControlRoom extends DurableObject<ControlEnv> {
  private core: RoomCore | null = null;
  private roomIdCache = '';

  private getCore(roomId: string): RoomCore {
    if (!this.core) {
      const st = this.ctx.storage;
      const store: RoomStore = { get: (k) => st.get(k), put: async (k, v) => { await st.put(k, v); }, delete: async (k) => { await st.delete(k); } };
      // KHONG co D1 (hoac CONTROL_MODE=open, chi de thu): OpenPolicy. Production luon co DB_CORE => chinh sach that.
      const policy: RoomPolicy = this.env.DB_CORE && this.env.CONTROL_MODE !== 'open' ? new SqlRoomPolicy(d1Sql(this.env.DB_CORE)) : new OpenPolicy();
      this.core = new RoomCore(roomId, store, policy, () => this.ctx.getWebSockets().map(wrap));
    }
    return this.core;
  }

  override async fetch(req: Request): Promise<Response> {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('Can WebSocket', { status: 426 });
    const url = new URL(req.url);
    const m = CONTROL_PATH.exec(url.pathname);
    const role = url.searchParams.get('role');
    if (!m || !ROOM_RE.test(m[1]!) || (role !== 'tv' && role !== 'phone')) return new Response('Sai duong dan', { status: 404 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role: role as Role, authed: false, bornAt: Date.now() } satisfies Att);
    this.roomIdCache = m[1]!;
    await this.ctx.storage.put('roomId', m[1]!);
    this.getCore(m[1]!);
    await this.ctx.storage.setAlarm(Date.now() + AUTH_TIMEOUT_MS + 1000);
    return new Response(null, { status: 101, webSocket: client });
  }

  private async roomId(): Promise<string> {
    if (!this.roomIdCache) this.roomIdCache = (await this.ctx.storage.get<string>('roomId')) ?? '';
    return this.roomIdCache;
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> { await this.getCore(await this.roomId()).onMessage(wrap(ws), data); }
  override async webSocketClose(ws: WebSocket): Promise<void> { this.getCore(await this.roomId()).onClose(wrap(ws)); try { ws.close(); } catch { /* da dong */ } }
  override async webSocketError(ws: WebSocket): Promise<void> { await this.webSocketClose(ws); }
  override async alarm(): Promise<void> { this.getCore(await this.roomId()).expireUnauthed(AUTH_TIMEOUT_MS); }
}
