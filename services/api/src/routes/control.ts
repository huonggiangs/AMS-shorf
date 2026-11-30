// "Dieu khien": quan ly cac phong relay dieu khien TV tu dien thoai (app Mindo) qua Internet. Xem docs/CONTROL-RELAY.md.
// Nguon su that: bang D1 `control_rooms` (migration 0031). Durable Object ControlRoom (edge-gateway) doc bang nay khi dien thoai xac thuc va moi ~15 giay
// theo nhip ping cua TV, nen bat/tat goi, thu hoi, dat lai co hieu luc trong chua toi 1 phut (khong can goi truc tiep sang Worker kia).
// Quyen: dung module `devices` (view = xem, write = doi goi/thu hoi/dat lai). KHONG bao gio tra ve hay ghi noi dung lenh dieu khien (relay khong thay noi dung).
import { Hono } from 'hono';
import { z } from 'zod';
import { audit as auditCtx } from '../lib/audit-ctx.js';
import { notFound, unprocessable } from '../lib/errors.js';
import { getRt, jsonParse, num, parseBody } from '../lib/http.js';
import type { Ctx } from '../lib/http.js';
import { requirePerm } from '../auth/middleware.js';
import type { AppEnv } from '../types.js';

const ROOM_RE = /^[A-Za-z0-9_-]{43}$/;
/** TV ping moi 30 giay; qua 120 giay khong thay nhip thi coi la ngoai tuyen du bang co tv_online = 1 (DO bi thu hoi giua chung...). */
export const ONLINE_WINDOW_MS = 120_000;

interface RoomRow {
  room_id: string;
  name: string;
  plan_active: number;
  plan_until: string | null;
  created_at: string;
  last_seen_at: string | null;
  revoked: number;
  reset_gen: number;
  tv_online: number;
}
const COLS = 'room_id, name, plan_active, plan_until, created_at, last_seen_at, revoked, reset_gen, tv_online';

export type PlanStatus = 'off' | 'active' | 'expired';
export function present(r: RoomRow, nowMs: number) {
  const until = r.plan_until ? Date.parse(r.plan_until) : null;
  const planStatus: PlanStatus = !r.plan_active ? 'off' : until !== null && until <= nowMs ? 'expired' : 'active';
  const seen = r.last_seen_at ? Date.parse(r.last_seen_at) : null;
  const online = !r.revoked && !!r.tv_online && seen !== null && nowMs - seen <= ONLINE_WINDOW_MS;
  return {
    room_id: r.room_id,
    short_id: r.room_id.slice(0, 8),
    name: r.name,
    tv_online: online,
    last_seen_at: r.last_seen_at,
    plan_active: !!r.plan_active,
    plan_until: r.plan_until,
    plan_status: planStatus,
    revoked: !!r.revoked,
    reset_gen: num(r.reset_gen),
    created_at: r.created_at,
  };
}

async function requireRoom(c: Ctx): Promise<RoomRow> {
  const id = c.req.param('id') ?? '';
  const row = ROOM_RE.test(id) ? (await getRt(c).db.query<RoomRow>(`SELECT ${COLS} FROM control_rooms WHERE room_id = ?`, [id]))[0] : undefined;
  if (!row) throw notFound('Không tìm thấy phòng điều khiển.', 'control_room_not_found');
  return row;
}

const patchBody = z.object({
  name: z.string().trim().max(80, 'Tên tối đa 80 ký tự').optional(),
  plan_active: z.boolean().optional(),
  /** ISO 8601; null = không giới hạn thời gian */
  plan_until: z.string().datetime({ message: 'Ngày hết hạn không hợp lệ' }).nullable().optional(),
}).strict();

export function controlRoutes(): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.get('/rooms', requirePerm('devices', 'view'), async (c) => {
    const rt = getRt(c);
    const q = (c.req.query('q') ?? '').trim().slice(0, 60);
    const status = c.req.query('status');
    const rows = await rt.db.query<RoomRow>(`SELECT ${COLS} FROM control_rooms ORDER BY COALESCE(last_seen_at, created_at) DESC, room_id LIMIT 500`);
    const now = rt.clock.now().getTime();
    let items = rows.map((x) => present(x, now));
    if (q) { const l = q.toLowerCase(); items = items.filter((x) => x.name.toLowerCase().includes(l) || x.room_id.toLowerCase().startsWith(l)); }
    if (status === 'online') items = items.filter((x) => x.tv_online);
    else if (status === 'offline') items = items.filter((x) => !x.tv_online);
    return c.json({
      items,
      total: items.length,
      summary: { online: items.filter((x) => x.tv_online).length, plan_active: items.filter((x) => x.plan_status === 'active').length, revoked: items.filter((x) => x.revoked).length },
    });
  });

  r.get('/rooms/:id', requirePerm('devices', 'view'), async (c) => c.json(present(await requireRoom(c), getRt(c).clock.now().getTime())));

  // Tên phòng + bật/tắt gói trả phí + hạn gói.
  r.patch('/rooms/:id', requirePerm('devices', 'write'), async (c) => {
    const rt = getRt(c);
    const room = await requireRoom(c);
    const b = await parseBody(c, patchBody);
    const name = b.name ?? room.name;
    const active = b.plan_active ?? !!room.plan_active;
    const until = b.plan_until === undefined ? room.plan_until : b.plan_until;
    if (active && until && Date.parse(until) <= rt.clock.now().getTime()) throw unprocessable('Ngày hết hạn phải ở tương lai khi bật gói.', 'plan_until_past');
    await rt.db.tx(async (db) => {
      await db.run('UPDATE control_rooms SET name = ?, plan_active = ?, plan_until = ? WHERE room_id = ?', [name, active ? 1 : 0, until, room.room_id]);
      await auditCtx(c, db, {
        action: b.plan_active !== undefined || b.plan_until !== undefined ? 'control.plan_set' : 'control.room_rename',
        objectType: 'control_room',
        objectId: room.room_id,
        diff: { from: { name: room.name, plan_active: !!room.plan_active, plan_until: room.plan_until }, to: { name, plan_active: active, plan_until: until } },
      });
    });
    return c.json(present({ ...room, name, plan_active: active ? 1 : 0, plan_until: until }, rt.clock.now().getTime()));
  });

  // Thu hồi (chặn cả TV và điện thoại) hoặc bỏ thu hồi.
  r.post('/rooms/:id/revoke', requirePerm('devices', 'write'), async (c) => {
    const rt = getRt(c);
    const room = await requireRoom(c);
    const b = await parseBody(c, z.object({ revoked: z.boolean().default(true) }).strict());
    await rt.db.tx(async (db) => {
      await db.run('UPDATE control_rooms SET revoked = ? WHERE room_id = ?', [b.revoked ? 1 : 0, room.room_id]);
      await auditCtx(c, db, { action: b.revoked ? 'control.revoke' : 'control.unrevoke', objectType: 'control_room', objectId: room.room_id, diff: { revoked: b.revoked } });
    });
    return c.json(present({ ...room, revoked: b.revoked ? 1 : 0 }, rt.clock.now().getTime()));
  });

  // Đặt lại: tăng reset_gen; DO xóa khóa TV + danh sách điện thoại và ngắt phiên ở nhịp ping kế tiếp => TV phải ghép lại.
  r.post('/rooms/:id/reset', requirePerm('devices', 'write'), async (c) => {
    const rt = getRt(c);
    const room = await requireRoom(c);
    const gen = num(room.reset_gen) + 1;
    await rt.db.tx(async (db) => {
      await db.run('UPDATE control_rooms SET reset_gen = ? WHERE room_id = ?', [gen, room.room_id]);
      await auditCtx(c, db, { action: 'control.reset', objectType: 'control_room', objectId: room.room_id, diff: { reset_gen: gen } });
    });
    return c.json(present({ ...room, reset_gen: gen }, rt.clock.now().getTime()));
  });

  // Nhật ký: thao tác của quản trị viên + sự kiện hệ thống (tạo phòng, khóa chống dò, đặt lại đã áp dụng). Không có nội dung lệnh.
  r.get('/audit', requirePerm('devices', 'view'), async (c) => {
    const rt = getRt(c);
    const roomId = c.req.query('room_id');
    if (roomId !== undefined && !ROOM_RE.test(roomId)) throw unprocessable('Mã phòng không hợp lệ.', 'validation_error');
    const lim = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 100) || 100));
    const where = roomId ? "l.object_type = 'control_room' AND l.object_id = ?" : "l.object_type = 'control_room'";
    const rows = await rt.db.query<{ id: string; ts: string; actor_id: string | null; actor_name: string | null; action: string; object_id: string | null; diff: string | null }>(
      `SELECT l.id, l.ts, l.actor_id, a.name AS actor_name, l.action, l.object_id, l.diff FROM audit_log l LEFT JOIN admins a ON a.id = l.actor_id WHERE ${where} ORDER BY l.ts DESC, l.id DESC LIMIT ${lim}`,
      roomId ? [roomId] : [],
    );
    return c.json({
      items: rows.map((l) => ({ id: l.id, at: l.ts, actor: l.actor_name ?? (l.actor_id ? l.actor_id : 'Hệ thống'), action: l.action, room_id: l.object_id, short_id: l.object_id?.slice(0, 8) ?? null, diff: jsonParse(l.diff, null) })),
      total: rows.length,
    });
  });

  return r;
}
