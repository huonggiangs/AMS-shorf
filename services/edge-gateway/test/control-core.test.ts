import { describe, expect, it } from 'vitest';
import { RoomCore, type Att, type RoomStore, type Sock } from '../src/control/core.js';
import type { PhoneDecision, RoomPolicy, RoomState } from '../src/control/policy.js';
import { authMessage, unwrapFromTv, wrapForTv, MAX_FRAME, type Role } from '../src/control/protocol.js';
import { bytesToB64 } from '../src/control/crypto.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Chinh sach trong bo nho: mo phong bang control_rooms (D1). */
class FakePolicy implements RoomPolicy {
  plan: PhoneDecision = 'ok'; revoked = false; resetGen = 0; online: boolean | null = null; events: string[] = []; beats = 0; down = false;
  async peek(): Promise<RoomState> { if (this.down) throw new Error('d1'); return { revoked: this.revoked, resetGen: this.resetGen }; }
  async tvAuthed(): Promise<RoomState> { this.online = true; return this.peek(); }
  async heartbeat(): Promise<RoomState> { this.beats++; if (this.down) throw new Error('d1'); this.online = true; return this.peek(); }
  async tvOffline(): Promise<void> { this.online = false; }
  async phoneDecision(): Promise<PhoneDecision> { if (this.down) throw new Error('d1'); return this.revoked ? 'revoked' : this.plan; }
  async event(_r: string, a: string): Promise<void> { this.events.push(a); }
}

const ROOM = 'A'.repeat(43);
class FakeSock implements Sock {
  sent: (string | Uint8Array)[] = []; closed: { code: number; reason: string } | null = null; a: Att;
  constructor(role: Role, public t: () => number) { this.a = { role, authed: false, bornAt: t() }; }
  send(d: string | Uint8Array) { this.sent.push(d); }
  close(code: number, reason: string) { this.closed = { code, reason }; }
  att() { return this.a; } setAtt(a: Att) { this.a = a; }
  ctl(): any[] { return this.sent.filter((x) => typeof x === 'string').map((x) => JSON.parse(x as string)); }
  last(): any { return this.ctl().at(-1); }
}
function memStore(): RoomStore { const m = new Map<string, unknown>(); return { get: async (k) => m.get(k) as any, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } }; }
async function keypair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { kp, pub: bytesToB64(pub) };
}
type KP = Awaited<ReturnType<typeof keypair>>['kp'];
async function sign(kp: KP, msg: string) { return bytesToB64(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(msg)))); }
let nonceN = 0;
const nonce = () => 'n' + String(++nonceN).padStart(20, '0');

async function authMsg(role: Role, id: string, kp: KP, pub: string | undefined, ts: number, room = ROOM, nn = nonce()) {
  return JSON.stringify({ kind: 'auth', deviceId: id, ts, nonce: nn, sig: await sign(kp, authMessage(role, room, id, ts, nn)), ...(pub ? { pub } : {}) });
}
function setup(plan = true) {
  const policy = new FakePolicy(); policy.plan = plan ? 'ok' : 'plan';
  let now = 1_000_000; const socks: FakeSock[] = [];
  const t = () => now; let sid = 0;
  const store = memStore();
  const core = new RoomCore(ROOM, store, policy, () => socks, t, () => 'sid' + ++sid);
  const mk = (role: Role) => { const s = new FakeSock(role, t); socks.push(s); return s; };
  return { core, mk, t, adv: (ms: number) => { now += ms; }, socks, store, policy };
}
async function pairedRoom(env = setup()) {
  const tv = await keypair(); const ph = await keypair();
  const tvS = env.mk('tv');
  await env.core.onMessage(tvS, await authMsg('tv', 'tv1', tv.kp, tv.pub, env.t()));
  await env.core.onMessage(tvS, JSON.stringify({ kind: 'peers', set: [{ id: 'ph1', pub: ph.pub }] }));
  return { env, tv, ph, tvS };
}

describe('xác thực', () => {
  it('TV đăng ký lần đầu (TOFU) rồi chỉ khóa đó vào được', async () => {
    const env = setup(); const a = await keypair(); const b = await keypair();
    const s1 = env.mk('tv'); await env.core.onMessage(s1, await authMsg('tv', 'tv1', a.kp, a.pub, env.t()));
    expect(s1.last().kind).toBe('ready');
    const s2 = env.mk('tv'); await env.core.onMessage(s2, await authMsg('tv', 'tv1', b.kp, b.pub, env.t()));
    expect(s2.last().code).toBe('BAD_AUTH'); expect(s2.closed).not.toBeNull();
  });
  it('điện thoại đã ghép vào được, ready báo TV online', async () => {
    const { env, ph } = await pairedRoom();
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    expect(p.last()).toMatchObject({ kind: 'ready', role: 'phone', tv: 'online' });
  });
  it('chữ ký sai / thiết bị lạ / sai phòng bị từ chối', async () => {
    const { env, ph } = await pairedRoom(); const other = await keypair();
    for (const [id, kp, room] of [['ph1', other.kp, ROOM], ['stranger', ph.kp, ROOM], ['ph1', ph.kp, 'B'.repeat(43)]] as const) {
      const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', id, kp, undefined, env.t(), room));
      expect(p.last().code).toBe('BAD_AUTH'); expect(p.closed?.code).toBe(1008);
    }
  });
  it('chữ ký của vai trò khác không dùng được (phone ký như tv)', async () => {
    const { env, ph } = await pairedRoom();
    const p = env.mk('phone'); const ts = env.t(); const nn = nonce();
    const sig = await sign(ph.kp, authMessage('tv', ROOM, 'ph1', ts, nn));
    await env.core.onMessage(p, JSON.stringify({ kind: 'auth', deviceId: 'ph1', ts, nonce: nn, sig }));
    expect(p.last().code).toBe('BAD_AUTH');
  });
  it('chặn phát lại cùng nonce và giờ lệch quá xa', async () => {
    const { env, ph } = await pairedRoom();
    const nn = nonce(); const m = await authMsg('phone', 'ph1', ph.kp, undefined, env.t(), ROOM, nn);
    const p1 = env.mk('phone'); await env.core.onMessage(p1, m); expect(p1.last().kind).toBe('ready');
    const p2 = env.mk('phone'); await env.core.onMessage(p2, m); expect(p2.last().code).toBe('REPLAY');
    const p3 = env.mk('phone'); await env.core.onMessage(p3, await authMsg('phone', 'ph1', ph.kp, undefined, env.t() - 10 * 60_000));
    expect(p3.last().code).toBe('BAD_AUTH');
  });
  it('khung nhị phân trước khi xác thực bị từ chối', async () => {
    const env = setup(); const p = env.mk('phone'); await env.core.onMessage(p, new Uint8Array([1, 2, 3]).buffer);
    expect(p.last().code).toBe('BAD_AUTH');
  });
  it('xác thực sai liên tiếp khóa phòng (chống dò roomId/token)', async () => {
    const { env, ph } = await pairedRoom(); const bad = await keypair();
    for (let i = 0; i < 10; i++) { const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', bad.kp, undefined, env.t())); }
    const good = env.mk('phone'); await env.core.onMessage(good, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    expect(good.last().code).toBe('RATE_LIMIT');
    env.adv(301_000);
    const again = env.mk('phone'); await env.core.onMessage(again, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    expect(again.last().kind).toBe('ready');
  });
  it('socket không xác thực bị đóng sau hạn', () => {
    const env = setup(); const p = env.mk('phone'); env.adv(9000);
    expect(env.core.expireUnauthed(8000)).toBe(1); expect(p.closed?.reason).toBe('AUTH_TIMEOUT');
  });
});

describe('thu hồi / đặt lại từ trang quản trị', () => {
  it('phòng bị thu hồi: TV mới và điện thoại đều bị từ chối REVOKED', async () => {
    const { env, ph } = await pairedRoom(); env.policy.revoked = true;
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    expect(p.last().code).toBe('REVOKED');
    const tv = await keypair(); const t2 = env.mk('tv'); await env.core.onMessage(t2, await authMsg('tv', 'tv1', tv.kp, tv.pub, env.t()));
    expect(t2.last().code).toBe('REVOKED'); expect(t2.closed?.code).toBe(1008);
  });
  it('thu hồi khi đang nối: nhịp ping kế tiếp ngắt TV và điện thoại; ping dày chỉ hỏi D1 mỗi 15 giây', async () => {
    const { env, ph, tvS } = await pairedRoom();
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    env.adv(16_000);
    for (let i = 0; i < 5; i++) await env.core.onMessage(tvS, JSON.stringify({ kind: 'ping' }));
    expect(env.policy.beats).toBe(1);
    env.policy.revoked = true; env.adv(16_000);
    await env.core.onMessage(tvS, JSON.stringify({ kind: 'ping' }));
    expect(tvS.closed?.reason).toBe('REVOKED'); expect(p.closed?.reason).toBe('REVOKED');
  });
  it('đặt lại: xóa khóa TV + danh sách điện thoại, ngắt phiên; TV ghép lại bằng khóa MỚI được chấp nhận', async () => {
    const { env, ph, tvS } = await pairedRoom();
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    env.policy.resetGen = 1; env.adv(16_000);
    await env.core.onMessage(tvS, JSON.stringify({ kind: 'ping' }));
    expect(tvS.closed?.reason).toBe('RESET'); expect(p.closed).not.toBeNull();
    expect(env.policy.events).toContain('control.reset_applied');
    const old = env.mk('phone'); await env.core.onMessage(old, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    expect(old.last().code).toBe('BAD_AUTH'); // danh sách điện thoại đã xóa: phải ghép lại
    const nk = await keypair(); const t2 = env.mk('tv');
    await env.core.onMessage(t2, await authMsg('tv', 'tv1', nk.kp, nk.pub, env.t()));
    expect(t2.ctl().some((c) => c.kind === 'ready')).toBe(true);
  });
  it('TV ngoại tuyến lúc đặt lại: lần xác thực kế tiếp áp dụng đặt lại', async () => {
    const { env } = await pairedRoom();
    env.policy.resetGen = 3;
    const nk = await keypair(); const t2 = env.mk('tv');
    await env.core.onMessage(t2, await authMsg('tv', 'tv1', nk.kp, nk.pub, env.t()));
    expect(t2.last().kind).toBe('ready');
  });
  it('khóa phòng ghi nhật ký control.lockout', async () => {
    const { env } = await pairedRoom(); const bad = await keypair();
    for (let i = 0; i < 10; i++) { const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', bad.kp, undefined, env.t())); }
    expect(env.policy.events).toContain('control.lockout');
  });
});

describe('gói trả phí', () => {
  it('không có gói: PLAN_REQUIRED (sau khi xác thực đúng)', async () => {
    const env = setup(false); const { ph } = await pairedRoom(env);
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    expect(p.last().code).toBe('PLAN_REQUIRED');
  });
  it('gói hết hạn giữa chừng: điện thoại đang nối bị ngắt ở nhịp ping kế tiếp của TV', async () => {
    const { env, ph, tvS } = await pairedRoom();
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    expect(p.last().kind).toBe('ready');
    env.policy.plan = 'plan'; env.adv(20_000);
    await env.core.onMessage(tvS, JSON.stringify({ kind: 'ping' }));
    expect(p.last().code).toBe('REVOKED'); expect(p.closed?.reason).toBe('PLAN_REQUIRED');
  });
  it('D1 lỗi: điện thoại bị chặn an toàn (PLAN_REQUIRED), TV vẫn ping được', async () => {
    const { env, ph, tvS } = await pairedRoom();
    env.policy.down = true;
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    expect(p.last().code).toBe('PLAN_REQUIRED');
    env.adv(20_000); await env.core.onMessage(tvS, JSON.stringify({ kind: 'ping' }));
    expect(tvS.last().kind).toBe('pong'); expect(tvS.closed).toBeNull();
  });
});

describe('chuyển tiếp', () => {
  it('phone -> TV có sid, TV -> phone đúng sid, nhị phân và văn bản', async () => {
    const { env, ph, tvS } = await pairedRoom();
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    const open = tvS.ctl().find((c) => c.kind === 'open'); expect(open.device).toBe('ph1');
    await env.core.onMessage(p, JSON.stringify({ type: 'hello' }));
    const w = tvS.sent.at(-1) as Uint8Array; const u = unwrapFromTv(w)!;
    expect(u.sid).toBe(open.sid); expect(u.isText).toBe(true); expect(new TextDecoder().decode(u.payload)).toBe('{"type":"hello"}');
    await env.core.onMessage(p, new Uint8Array([9, 8, 7]).buffer);
    expect(unwrapFromTv(tvS.sent.at(-1) as Uint8Array)!.isText).toBe(false);
    await env.core.onMessage(tvS, wrapForTv(open.sid, false, new Uint8Array([5, 5])).buffer as ArrayBuffer);
    expect(p.sent.at(-1)).toEqual(new Uint8Array([5, 5]));
    await env.core.onMessage(tvS, wrapForTv('khong-co', false, new Uint8Array([1])).buffer as ArrayBuffer); // sid lạ: bỏ
  });
  it('TV offline: báo TV_OFFLINE ngay, không xếp hàng; TV vào lại thì phone được báo online', async () => {
    const { env, ph, tvS } = await pairedRoom();
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    env.socks.splice(env.socks.indexOf(tvS), 1); env.core.onClose(tvS);
    expect(p.last()).toMatchObject({ kind: 'peer', tv: 'offline' });
    await env.core.onMessage(p, JSON.stringify({ x: 1 })); expect(p.last().code).toBe('TV_OFFLINE');
    const tv2 = env.mk('tv'); const tvKey = await keypair();
    await env.core.onMessage(tv2, await authMsg('tv', 'tv1', tvKey.kp, tvKey.pub, env.t())); // khóa khác: bị từ chối
    expect(tv2.last().code).toBe('BAD_AUTH');
  });
  it('TV nối lại đúng khóa: phone được báo online và TV nhận lại danh sách open', async () => {
    const env = setup(); const tv = await keypair(); const ph = await keypair();
    const t1 = env.mk('tv'); await env.core.onMessage(t1, await authMsg('tv', 'tv1', tv.kp, tv.pub, env.t()));
    await env.core.onMessage(t1, JSON.stringify({ kind: 'peers', set: [{ id: 'ph1', pub: ph.pub }] }));
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    env.socks.splice(env.socks.indexOf(t1), 1); env.core.onClose(t1);
    const t2 = env.mk('tv'); await env.core.onMessage(t2, await authMsg('tv', 'tv1', tv.kp, tv.pub, env.t()));
    expect(p.last()).toMatchObject({ kind: 'peer', tv: 'online' });
    expect(t2.ctl().some((c) => c.kind === 'open' && c.device === 'ph1')).toBe(true);
  });
  it('khung quá 64 KB bị từ chối; vượt tốc độ báo RATE_LIMIT', async () => {
    const { env, ph } = await pairedRoom();
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    for (let i = 0; i < 31; i++) await env.core.onMessage(p, '{}');
    expect(p.last().code).toBe('RATE_LIMIT');
    env.adv(1500);
    await env.core.onMessage(p, new Uint8Array(MAX_FRAME + 1000).buffer);
    expect(p.last().code).toBe('TOO_LARGE'); expect(p.closed?.code).toBe(1008);
  });
  it('thu hồi: TV đặt lại danh sách ngắt điện thoại bị bỏ; reset ngắt tất cả', async () => {
    const { env, ph, tvS } = await pairedRoom();
    const p = env.mk('phone'); await env.core.onMessage(p, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    await env.core.onMessage(tvS, JSON.stringify({ kind: 'peers', set: [] }));
    expect(p.last().code).toBe('REVOKED'); expect(p.closed).not.toBeNull();
    const p2 = env.mk('phone'); await env.core.onMessage(p2, await authMsg('phone', 'ph1', ph.kp, undefined, env.t()));
    expect(p2.last().code).toBe('BAD_AUTH');
  });
  it('quá số điện thoại tối đa: ROOM_FULL', async () => {
    const env = setup(); const tv = await keypair(); const tvS = env.mk('tv');
    await env.core.onMessage(tvS, await authMsg('tv', 'tv1', tv.kp, tv.pub, env.t()));
    const keys = await Promise.all([1, 2, 3, 4, 5].map(() => keypair()));
    await env.core.onMessage(tvS, JSON.stringify({ kind: 'peers', set: keys.map((k, i) => ({ id: 'p' + i, pub: k.pub })) }));
    const outs: FakeSock[] = [];
    for (let i = 0; i < 5; i++) { const p = env.mk('phone'); outs.push(p); await env.core.onMessage(p, await authMsg('phone', 'p' + i, keys[i]!.kp, undefined, env.t())); }
    expect(outs[4]!.last().code).toBe('ROOM_FULL');
  });
});
