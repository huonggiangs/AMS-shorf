// "Dieu khien": API quan tri phong relay (control_rooms). Quyen, audit, hieu luc voi chinh sach cua Durable Object (SqlRoomPolicy), khong lo noi dung.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seed } from '@ams/db';
import { createTestRuntime } from '@ams/runtime';
import type { TestRuntime } from '@ams/runtime';
import { SqlRoomPolicy } from '@ams/edge-gateway/control';
import { createApp } from '../src/app.js';
import { login, NOW, type Env, type Session } from './helpers.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
let rt: TestRuntime;
let env: Env;
let admin: Session;
let devops: Session;
let content: Session;
let finance: Session;
let lan: Session;
let pol: SqlRoomPolicy;

const R1 = 'a'.repeat(43);
const R2 = 'b'.repeat(43);
const base = '/admin/v1/control';

beforeAll(async () => {
  rt = await createTestRuntime({ now: NOW, dialect: 'sqlite', env: { SCRYPT_N: '1024' } });
  const s = await seed(rt, { log: false, passwordParams: { N: 1024 }, deviceCount: 2 });
  const creds = new Map(s.credentials.map((c) => [c.email, c]));
  env = {
    rt,
    app: createApp(rt),
    seed: s,
    cred: (email) => { const c = creds.get(email)!; return { password: c.password!, totpSecret: c.totpSecret!, role: c.role }; },
    byRole: (role, nth = 0) => s.credentials.filter((c) => c.role === role && c.status === 'active')[nth]!.email,
  };
  admin = await login(env, env.byRole('super_admin'));
  devops = await login(env, env.byRole('device_ops'));
  content = await login(env, env.byRole('content_manager'));
  finance = await login(env, env.byRole('finance'));
  lan = await login(env, 'lan@vinamilk.example');
  pol = new SqlRoomPolicy(rt.db);
  // phòng do Durable Object tạo khi TV xác thực lần đầu
  await pol.tvAuthed(R1, rt.clock.now().getTime());
  await pol.tvAuthed(R2, rt.clock.now().getTime() - 3_600_000);
  await pol.tvOffline(R2, rt.clock.now().getTime() - 3_000_000);
}, 120_000);
afterAll(async () => rt.close());

const actions = async (id: string) => (await rt.db.query<{ action: string }>("SELECT action FROM audit_log WHERE object_type = 'control_room' AND object_id = ? ORDER BY ts, id", [id])).map((x) => x.action);

describe('danh sách phòng', () => {
  it('hiển thị tên, TV trực tuyến/ngoại tuyến, lần cuối, gói; phòng mới chưa có gói', async () => {
    const r = await devops.json('GET', `${base}/rooms`);
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(2);
    const a = r.body.items.find((x: any) => x.room_id === R1);
    const b = r.body.items.find((x: any) => x.room_id === R2);
    expect(a).toMatchObject({ tv_online: true, plan_active: false, plan_status: 'off', revoked: false, short_id: 'aaaaaaaa' });
    expect(b.tv_online).toBe(false);
    expect(r.body.summary).toMatchObject({ online: 1, plan_active: 0, revoked: 0 });
  });
  it('TV im quá 120 giây (tv_online còn 1) vẫn tính ngoại tuyến', async () => {
    await rt.db.run('UPDATE control_rooms SET last_seen_at = ? WHERE room_id = ?', [new Date(rt.clock.now().getTime() - 200_000).toISOString(), R1]);
    expect((await devops.json('GET', `${base}/rooms?status=online`)).body.total).toBe(0);
    await pol.heartbeat(R1, rt.clock.now().getTime());
    expect((await devops.json('GET', `${base}/rooms?status=online`)).body.total).toBe(1);
  });
  it('tìm theo tên và theo mã', async () => {
    await devops.json('PATCH', `${base}/rooms/${R2}`, { name: 'Sảnh Vincom' });
    expect((await devops.json('GET', `${base}/rooms?q=vincom`)).body.items.map((x: any) => x.room_id)).toEqual([R2]);
    expect((await devops.json('GET', `${base}/rooms?q=aaaa`)).body.items.map((x: any) => x.room_id)).toEqual([R1]);
  });
});

describe('gói trả phí', () => {
  it('bật gói có hạn: DO cho điện thoại vào; audit control.plan_set có trước/sau', async () => {
    const until = new Date(rt.clock.now().getTime() + 30 * 86_400_000).toISOString();
    const r = await devops.json('PATCH', `${base}/rooms/${R1}`, { plan_active: true, plan_until: until });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ plan_active: true, plan_status: 'active', plan_until: until });
    expect(await pol.phoneDecision(R1, rt.clock.now().getTime())).toBe('ok');
    const d = (await rt.db.query<{ diff: string }>("SELECT diff FROM audit_log WHERE action = 'control.plan_set' AND object_id = ?", [R1]))[0]!;
    expect(JSON.parse(d.diff)).toMatchObject({ from: { plan_active: false }, to: { plan_active: true, plan_until: until } });
  });
  it('hết hạn thì điện thoại bị chặn; tắt gói thì chặn; ngày quá khứ khi bật bị 422', async () => {
    expect(await pol.phoneDecision(R1, rt.clock.now().getTime() + 31 * 86_400_000)).toBe('plan');
    expect((await devops.json('PATCH', `${base}/rooms/${R1}`, { plan_until: '2020-01-01T00:00:00.000Z' })).body.error.code).toBe('plan_until_past');
    const off = await devops.json('PATCH', `${base}/rooms/${R1}`, { plan_active: false });
    expect(off.body.plan_status).toBe('off');
    expect(await pol.phoneDecision(R1, rt.clock.now().getTime())).toBe('plan');
  });
  it('dữ liệu sai: trường lạ, tên quá dài, ngày sai => 422', async () => {
    expect((await devops.json('PATCH', `${base}/rooms/${R1}`, { evil: 1 })).status).toBe(422);
    expect((await devops.json('PATCH', `${base}/rooms/${R1}`, { name: 'x'.repeat(81) })).status).toBe(422);
    expect((await devops.json('PATCH', `${base}/rooms/${R1}`, { plan_until: 'mai' })).status).toBe(422);
  });
});

describe('thu hồi / đặt lại', () => {
  it('thu hồi chặn TV và điện thoại; bỏ thu hồi mở lại; có audit', async () => {
    const r = await devops.json('POST', `${base}/rooms/${R1}/revoke`, {});
    expect(r.body).toMatchObject({ revoked: true, tv_online: false });
    expect(await pol.phoneDecision(R1, rt.clock.now().getTime())).toBe('revoked');
    expect((await pol.peek(R1)).revoked).toBe(true);
    expect((await devops.json('POST', `${base}/rooms/${R1}/revoke`, { revoked: false })).body.revoked).toBe(false);
    expect((await pol.peek(R1)).revoked).toBe(false);
    expect(await actions(R1)).toEqual(expect.arrayContaining(['control.revoke', 'control.unrevoke']));
  });
  it('đặt lại tăng reset_gen (DO thấy ở nhịp ping) và ghi audit', async () => {
    expect((await pol.peek(R1)).resetGen).toBe(0);
    const r = await devops.json('POST', `${base}/rooms/${R1}/reset`, {});
    expect(r.body.reset_gen).toBe(1);
    expect((await pol.peek(R1)).resetGen).toBe(1);
    expect(await actions(R1)).toContain('control.reset');
  });
  it('phòng không tồn tại / mã sai => 404', async () => {
    expect((await devops.json('POST', `${base}/rooms/${'z'.repeat(43)}/reset`, {})).status).toBe(404);
    expect((await devops.json('PATCH', `${base}/rooms/abc`, { name: 'x' })).status).toBe(404);
  });
});

describe('nhật ký', () => {
  it('liệt kê thao tác của quản trị viên và sự kiện hệ thống, mới nhất trước; lọc theo phòng', async () => {
    const r = await devops.json('GET', `${base}/audit?room_id=${R1}`);
    expect(r.status).toBe(200);
    const acts = r.body.items.map((x: any) => x.action);
    expect(acts).toContain('control.room_created');
    expect(acts).toContain('control.reset');
    const sys = r.body.items.find((x: any) => x.action === 'control.room_created');
    expect(sys.actor).toBe('Hệ thống');
    const all = await devops.json('GET', `${base}/audit`);
    expect(all.body.items.some((x: any) => x.room_id === R2)).toBe(true);
    expect((await devops.json('GET', `${base}/audit?room_id=bad`)).status).toBe(422);
  });
  it('không bao giờ chứa nội dung lệnh: diff chỉ có trường quản trị', async () => {
    const rows = await rt.db.query<{ diff: string | null }>("SELECT diff FROM audit_log WHERE object_type = 'control_room'");
    for (const x of rows) expect(x.diff ?? '').not.toMatch(/nonce|sig|pub|payload|frame/i);
  });
});

describe('quyền', () => {
  it('xem: super_admin, device_ops, content_manager; ghi: super_admin, device_ops; finance/khách/chưa đăng nhập bị từ chối', async () => {
    for (const s of [admin, devops, content]) expect((await s.json('GET', `${base}/rooms`)).status).toBe(200);
    expect((await content.json('PATCH', `${base}/rooms/${R1}`, { name: 'x' })).status).toBe(403);
    expect((await content.json('POST', `${base}/rooms/${R1}/revoke`, {})).status).toBe(403);
    expect((await content.json('POST', `${base}/rooms/${R1}/reset`, {})).status).toBe(403);
    expect((await admin.json('PATCH', `${base}/rooms/${R1}`, { name: 'Phòng A' })).status).toBe(200);
    for (const s of [finance, lan]) {
      expect((await s.json('GET', `${base}/rooms`)).status).toBe(403);
      expect((await s.json('GET', `${base}/audit`)).status).toBe(403);
      expect((await s.json('POST', `${base}/rooms/${R1}/reset`, {})).status).toBe(403);
    }
    expect((await env.app.request(`${base}/rooms`)).status).toBe(401);
    expect((await admin.req('POST', `${base}/rooms/${R1}/reset`, {}, { csrf: null })).status).toBe(403);
  });
});
