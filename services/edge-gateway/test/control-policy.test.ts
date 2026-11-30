// SqlRoomPolicy chay tren schema that (migration 0031 + audit_log) qua SQLite cua test runtime.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestRuntime, type TestRuntime } from '@ams/runtime';
import { SqlRoomPolicy } from '../src/control/policy.js';
import { ROOM_RE } from '../src/control/protocol.js';

let rt: TestRuntime;
let pol: SqlRoomPolicy;
const ROOM = 'R'.repeat(43);
const NOW = Date.parse('2026-11-30T10:00:00Z');
beforeAll(async () => { rt = await createTestRuntime({ dialect: 'sqlite' }); pol = new SqlRoomPolicy(rt.db); });
afterAll(() => rt.close());

describe('SqlRoomPolicy (control_rooms)', () => {
  it('roomId đúng định dạng 43 ký tự base64url', () => { expect(ROOM_RE.test(ROOM)).toBe(true); expect(ROOM_RE.test('abc')).toBe(false); });
  it('phòng chưa có: điện thoại bị PLAN (không lộ tồn tại), peek không tạo hàng', async () => {
    expect(await pol.phoneDecision(ROOM, NOW)).toBe('plan');
    expect(await pol.peek(ROOM)).toEqual({ revoked: false, resetGen: 0 });
    expect((await rt.db.query('SELECT 1 FROM control_rooms WHERE room_id = ?', [ROOM])).length).toBe(0);
  });
  it('TV xác thực lần đầu tạo hàng + audit control.room_created (một lần), mặc định chưa có gói', async () => {
    const st = await pol.tvAuthed(ROOM, NOW);
    expect(st.created).toBe(true);
    expect((await pol.tvAuthed(ROOM, NOW + 1000)).created).toBe(false);
    const rows = await rt.db.query<{ tv_online: number; plan_active: number }>('SELECT tv_online, plan_active FROM control_rooms WHERE room_id = ?', [ROOM]);
    expect(rows[0]).toMatchObject({ tv_online: 1, plan_active: 0 });
    const au = await rt.db.query<{ n: number; diff: string }>("SELECT COUNT(*) AS n, MAX(diff) AS diff FROM audit_log WHERE action = 'control.room_created' AND object_id = ?", [ROOM]);
    expect(Number(au[0]!.n)).toBe(1);
    expect(au[0]!.diff).not.toContain(ROOM); // chi 8 ký tự đầu, không ghi nguyên roomId vào diff
    expect(await pol.phoneDecision(ROOM, NOW)).toBe('plan');
  });
  it('bật gói: ok; hết hạn: plan; thu hồi: revoked', async () => {
    await rt.db.run("UPDATE control_rooms SET plan_active = 1, plan_until = '2026-12-01T00:00:00.000Z' WHERE room_id = ?", [ROOM]);
    expect(await pol.phoneDecision(ROOM, NOW)).toBe('ok');
    expect(await pol.phoneDecision(ROOM, Date.parse('2026-12-02T00:00:00Z'))).toBe('plan');
    await rt.db.run('UPDATE control_rooms SET revoked = 1 WHERE room_id = ?', [ROOM]);
    expect(await pol.phoneDecision(ROOM, NOW)).toBe('revoked');
    expect((await pol.heartbeat(ROOM, NOW)).revoked).toBe(true);
  });
  it('tvOffline ghi tv_online = 0 và last_seen_at', async () => {
    await pol.tvOffline(ROOM, NOW + 5000);
    const r = (await rt.db.query<{ tv_online: number; last_seen_at: string }>('SELECT tv_online, last_seen_at FROM control_rooms WHERE room_id = ?', [ROOM]))[0]!;
    expect(r.tv_online).toBe(0); expect(r.last_seen_at).toBe(new Date(NOW + 5000).toISOString());
  });
});
