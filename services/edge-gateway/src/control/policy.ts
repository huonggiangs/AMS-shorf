// Chinh sach phong "Dieu khien": goi tra phi, thu hoi, dat lai, hien dien. Nguon su that la bang D1 `control_rooms` (migration 0031);
// trang quan tri (services/api, /admin/v1/control) doc/ghi cung bang do. Durable Object chi HOI (khong goi truc tiep Worker API).
// KHONG bao gio ghi noi dung khung vao day.

export interface SqlLike {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<unknown>;
}

export interface RoomState { revoked: boolean; resetGen: number; created?: boolean }
export type PhoneDecision = 'ok' | 'plan' | 'revoked';

export interface RoomPolicy {
  /** Doc trang thai (khong ghi). Hang chua co => {revoked:false,resetGen:0}. */
  peek(roomId: string): Promise<RoomState>;
  /** TV xac thuc xong: tao hang neu chua co, danh dau online. */
  tvAuthed(roomId: string, nowMs: number): Promise<RoomState>;
  /** Nhip ping 30 giay cua TV: cap nhat hien dien, tra trang thai hien tai (thu hoi / dat lai). */
  heartbeat(roomId: string, nowMs: number): Promise<RoomState>;
  tvOffline(roomId: string, nowMs: number): Promise<void>;
  phoneDecision(roomId: string, nowMs: number): Promise<PhoneDecision>;
  /** Ghi audit_log he thong (actor_id NULL). detail KHONG duoc chua noi dung khung hay khoa. */
  event(roomId: string, action: string, detail?: Record<string, unknown>): Promise<void>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const short = (roomId: string) => roomId.slice(0, 8);

export class SqlRoomPolicy implements RoomPolicy {
  constructor(private db: SqlLike, private newId: () => string = () => crypto.randomUUID()) {}

  private async row(roomId: string): Promise<{ revoked: number; reset_gen: number } | undefined> {
    return (await this.db.query<{ revoked: number; reset_gen: number }>('SELECT revoked, reset_gen FROM control_rooms WHERE room_id = ?', [roomId]))[0];
  }

  async peek(roomId: string): Promise<RoomState> {
    const r = await this.row(roomId);
    return { revoked: !!r?.revoked, resetGen: r?.reset_gen ?? 0 };
  }

  async tvAuthed(roomId: string, nowMs: number): Promise<RoomState> {
    const t = iso(nowMs);
    const before = await this.row(roomId);
    const created = !before;
    if (created) {
      await this.db.run('INSERT INTO control_rooms (room_id, name, created_at, last_seen_at, tv_online) VALUES (?, \'\', ?, ?, 1) ON CONFLICT(room_id) DO NOTHING', [roomId, t, t]);
      await this.event(roomId, 'control.room_created', { room: short(roomId) });
    } else {
      await this.db.run('UPDATE control_rooms SET tv_online = 1, last_seen_at = ? WHERE room_id = ?', [t, roomId]);
    }
    return { revoked: !!before?.revoked, resetGen: before?.reset_gen ?? 0, created };
  }

  async heartbeat(roomId: string, nowMs: number): Promise<RoomState> {
    // MOT cau (UPDATE ... RETURNING) thay cho UPDATE + SELECT: nua so luot D1 moi lan kiem tra (Workers Free). Hang chua co => khong dong tra ve.
    const r = (await this.db.query<{ revoked: number; reset_gen: number }>('UPDATE control_rooms SET tv_online = 1, last_seen_at = ? WHERE room_id = ? RETURNING revoked, reset_gen', [iso(nowMs), roomId]))[0];
    return { revoked: !!r?.revoked, resetGen: r?.reset_gen ?? 0 };
  }

  async tvOffline(roomId: string, nowMs: number): Promise<void> {
    await this.db.run('UPDATE control_rooms SET tv_online = 0, last_seen_at = ? WHERE room_id = ?', [iso(nowMs), roomId]);
  }

  async phoneDecision(roomId: string, nowMs: number): Promise<PhoneDecision> {
    const r = (await this.db.query<{ revoked: number; plan_active: number; plan_until: string | null }>('SELECT revoked, plan_active, plan_until FROM control_rooms WHERE room_id = ?', [roomId]))[0];
    if (!r) return 'plan';
    if (r.revoked) return 'revoked';
    if (!r.plan_active) return 'plan';
    if (r.plan_until && Date.parse(r.plan_until) <= nowMs) return 'plan';
    return 'ok';
  }

  async event(roomId: string, action: string, detail?: Record<string, unknown>): Promise<void> {
    await this.db.run('INSERT INTO audit_log (id, ts, actor_id, action, object_type, object_id, ip, diff) VALUES (?, ?, NULL, ?, \'control_room\', ?, NULL, ?)', [
      this.newId(), iso(Date.now()), action, roomId, detail ? JSON.stringify(detail) : null,
    ]);
  }
}

/** Chap nhan moi phong (chi de thu nghiem / chay khong co D1). */
export class OpenPolicy implements RoomPolicy {
  async peek(): Promise<RoomState> { return { revoked: false, resetGen: 0 }; }
  async tvAuthed(): Promise<RoomState> { return { revoked: false, resetGen: 0 }; }
  async heartbeat(): Promise<RoomState> { return { revoked: false, resetGen: 0 }; }
  async tvOffline(): Promise<void> { /* khong luu */ }
  async phoneDecision(): Promise<PhoneDecision> { return 'ok'; }
  async event(): Promise<void> { /* khong luu */ }
}
