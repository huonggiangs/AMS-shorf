import { bytesToB64, b64ToBytes, verifyEcdsa } from './crypto.js';
import type { RoomPolicy } from './policy.js';
import {
  AUTH_WINDOW_MS, FAIL_LOCK_MS, FAIL_MAX, FAIL_WINDOW_MS, ID_RE, MAX_FRAME, MAX_PHONES, NONCE_TTL_MS, PHONE_RATE_PER_SEC, TV_RATE_PER_SEC,
  authMessage, unwrapFromTv, wrapForTv, type ErrorCode, type Role,
} from './protocol.js';

export interface Att { role: Role; authed: boolean; bornAt: number; deviceId?: string; sid?: string }
export interface Sock {
  send(d: string | Uint8Array): void;
  close(code: number, reason: string): void;
  att(): Att;
  setAtt(a: Att): void;
}
export interface RoomStore {
  get<T>(k: string): Promise<T | undefined>;
  put(k: string, v: unknown): Promise<void>;
  delete(k: string): Promise<void>;
}
type Peer = { id: string; pub: string };
type FailState = { n: number; since: number; until: number };

const dec = new TextDecoder();
const enc = new TextEncoder();

/** Khoang toi thieu giua hai lan hoi D1 tu nhip ping cua TV (chong TV loi ping day dac gay tai D1). */
const PING_CHECK_MS = 60_000; // TV ping 30 s; hoi D1 moi 60 s (truoc 15 s => moi ping): thu hoi/dat lai co hieu luc trong <= ~60 s; van < ONLINE_WINDOW_MS (120 s) cua trang quan tri

/**
 * Logic một phòng (một TV + tối đa MAX_PHONES điện thoại), không phụ thuộc Cloudflare để kiểm thử.
 * KHÔNG ghi log nội dung, KHÔNG giữ hàng đợi lệnh: TV offline thì báo TV_OFFLINE ngay cho điện thoại.
 */
export class RoomCore {
  private rate = new WeakMap<Sock, { t: number; n: number }>();
  private lastCheck = 0;
  constructor(
    private roomId: string,
    private store: RoomStore,
    private policy: RoomPolicy,
    private socks: () => Sock[],
    private now: () => number = Date.now,
    private rand: () => string = () => Math.random().toString(16).slice(2, 10).padEnd(8, '0'),
  ) {}

  private sendCtl(s: Sock, o: Record<string, unknown>) { try { s.send(JSON.stringify({ ctl: true, ...o })); } catch { /* socket đã đóng */ } }
  private fail(s: Sock, code: ErrorCode, close = true) {
    this.sendCtl(s, { kind: 'error', code });
    if (close) { try { s.close(1008, code); } catch { /* đã đóng */ } }
  }
  private tvSock(): Sock | undefined { return this.socks().find((x) => { const a = x.att(); return a.authed && a.role === 'tv'; }); }
  private phones(): Sock[] { return this.socks().filter((x) => { const a = x.att(); return a.authed && a.role === 'phone'; }); }

  private allow(s: Sock, perSec: number): boolean {
    const t = this.now(); const r = this.rate.get(s);
    if (!r || t - r.t >= 1000) { this.rate.set(s, { t, n: 1 }); return true; }
    r.n++; return r.n <= perSec;
  }

  async onMessage(s: Sock, data: string | ArrayBuffer): Promise<void> {
    const size = typeof data === 'string' ? enc.encode(data).length : data.byteLength;
    if (size > MAX_FRAME + 128) { this.fail(s, 'TOO_LARGE'); return; }
    const a = s.att();
    if (!a.authed) { await this.handleAuth(s, a, data); return; }
    if (a.role === 'phone') {
      if (!this.allow(s, PHONE_RATE_PER_SEC)) { this.sendCtl(s, { kind: 'error', code: 'RATE_LIMIT' }); return; }
      const tv = this.tvSock();
      if (!tv) { this.sendCtl(s, { kind: 'error', code: 'TV_OFFLINE' }); return; }
      const isText = typeof data === 'string';
      tv.send(wrapForTv(a.sid!, isText, isText ? enc.encode(data) : new Uint8Array(data)));
      return;
    }
    // TV
    if (!this.allow(s, TV_RATE_PER_SEC)) { this.sendCtl(s, { kind: 'error', code: 'RATE_LIMIT' }); return; }
    if (typeof data === 'string') { await this.tvCtl(s, data); return; }
    const u = unwrapFromTv(new Uint8Array(data));
    if (!u) { this.fail(s, 'BAD_FRAME', false); return; }
    const ph = this.phones().find((p) => p.att().sid === u.sid);
    if (!ph) return; // điện thoại đã rời: bỏ
    ph.send(u.isText ? dec.decode(u.payload) : u.payload);
  }

  private async tvCtl(s: Sock, text: string) {
    let m: { ctl?: unknown; kind?: string; set?: unknown; sid?: unknown };
    try { m = JSON.parse(text); } catch { this.fail(s, 'BAD_FRAME', false); return; }
    if (m.kind === 'peers' && Array.isArray(m.set)) {
      const list: Peer[] = [];
      for (const p of m.set.slice(0, 16)) {
        const o = p as Peer;
        if (o && typeof o.id === 'string' && ID_RE.test(o.id) && typeof o.pub === 'string' && o.pub.length <= 120) list.push({ id: o.id, pub: o.pub });
      }
      await this.store.put('peers', list);
      // thu hồi: điện thoại đang nối mà không còn trong danh sách bị ngắt ngay
      for (const ph of this.phones()) if (!list.some((p) => p.id === ph.att().deviceId)) this.kick(ph, 'REVOKED');
      this.sendCtl(s, { kind: 'peers_ok', n: list.length });
    } else if (m.kind === 'close' && typeof m.sid === 'string') {
      const ph = this.phones().find((p) => p.att().sid === m.sid); if (ph) this.kick(ph, 'TV_CLOSED');
    } else if (m.kind === 'reset') {
      await this.store.delete('peers');
      for (const ph of this.phones()) this.kick(ph, 'REVOKED');
    } else if (m.kind === 'ping') {
      // moi ~60 giay hoi chinh sach (D1): thu hoi / dat lai tu trang quan tri co hieu luc o day; dong thoi cap nhat hien dien
      const t = this.now();
      if (t - this.lastCheck >= PING_CHECK_MS) {
        this.lastCheck = t;
        try {
          const st = await this.policy.heartbeat(this.roomId, t);
          if (st.revoked) { await this.revokeAll(s, 'REVOKED'); return; }
          const gen = await this.store.get<number>('gen');
          if (gen !== undefined && gen !== st.resetGen) { await this.applyReset(st.resetGen); await this.revokeAll(s, 'RESET'); return; }
          // goi het han giua chung: ngat dien thoai dang noi (phien dai khong duoc "dung lau hon goi")
          if (this.phones().length && (await this.policy.phoneDecision(this.roomId, t)) !== 'ok') for (const ph of this.phones()) this.kick(ph, 'PLAN_REQUIRED');
        } catch { /* D1 loi tam thoi: giu nguyen trang thai, khong lam rot phien */ }
      }
      this.sendCtl(s, { kind: 'pong' });
    }
  }
  /** Dat lai phong: quen khoa TV (TOFU lai) va danh sach dien thoai. */
  private async applyReset(gen: number): Promise<void> {
    await this.store.delete('tvPub'); await this.store.delete('peers'); await this.store.put('gen', gen);
    await this.safeEvent('control.reset_applied');
  }
  /** Ngat tat ca (dien thoai + TV) voi ma REVOKED; TV phai ghep lai (reset) hoac bi chan (thu hoi). */
  private async revokeAll(tv: Sock, why: string): Promise<void> {
    for (const ph of this.phones()) this.kick(ph, why);
    this.sendCtl(tv, { kind: 'error', code: 'REVOKED', why }); try { tv.close(1008, why); } catch { /* đã đóng */ }
  }
  private async safeEvent(action: string, detail?: Record<string, unknown>): Promise<void> { try { await this.policy.event(this.roomId, action, detail); } catch { /* khong de loi ghi nhat ky lam hong ket noi */ } }
  private kick(ph: Sock, why: string) { this.sendCtl(ph, { kind: 'error', code: 'REVOKED', why }); try { ph.close(1008, why); } catch { /* đã đóng */ } }

  private async recordFail(): Promise<void> {
    const t = this.now(); let f = (await this.store.get<FailState>('fail')) ?? { n: 0, since: t, until: 0 };
    if (t - f.since > FAIL_WINDOW_MS) f = { n: 0, since: t, until: f.until };
    f.n++;
    const locked = f.n >= FAIL_MAX;
    if (locked) { f = { n: 0, since: t, until: t + FAIL_LOCK_MS }; }
    await this.store.put('fail', f);
    if (locked) await this.safeEvent('control.lockout', { minutes: FAIL_LOCK_MS / 60_000 });
  }

  private async handleAuth(s: Sock, a: Att, data: string | ArrayBuffer): Promise<void> {
    const t = this.now();
    const f = await this.store.get<FailState>('fail');
    if (f && f.until > t) { this.fail(s, 'RATE_LIMIT'); return; }
    if (typeof data !== 'string') { await this.recordFail(); this.fail(s, 'BAD_AUTH'); return; }
    let m: { kind?: string; deviceId?: string; ts?: number; nonce?: string; sig?: string; pub?: string };
    try { m = JSON.parse(data); } catch { await this.recordFail(); this.fail(s, 'BAD_AUTH'); return; }
    const bad = async (code: ErrorCode = 'BAD_AUTH') => { await this.recordFail(); this.fail(s, code); };
    if (m.kind !== 'auth' || typeof m.deviceId !== 'string' || !ID_RE.test(m.deviceId) || typeof m.ts !== 'number' || !Number.isFinite(m.ts) ||
        typeof m.nonce !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(m.nonce) || typeof m.sig !== 'string' || m.sig.length > 120) return bad();
    if (Math.abs(t - m.ts) > AUTH_WINDOW_MS) return bad();

    let pub: string | undefined;
    if (a.role === 'tv') {
      if (typeof m.pub !== 'string' || m.pub.length > 120) return bad();
      pub = m.pub; // so khop voi khoa da nho (TOFU) sau khi xet thu hoi / dat lai, o duoi
    } else {
      const peers = (await this.store.get<Peer[]>('peers')) ?? [];
      pub = peers.find((p) => p.id === m.deviceId)?.pub;
      if (!pub) return bad();
    }
    let pubBytes: Uint8Array, sigBytes: Uint8Array;
    try { pubBytes = b64ToBytes(pub); sigBytes = b64ToBytes(m.sig); } catch { return bad(); }
    if (!(await verifyEcdsa(pubBytes, authMessage(a.role, this.roomId, m.deviceId, m.ts, m.nonce), sigBytes))) return bad();

    // chống phát lại: nonce chỉ dùng một lần trong NONCE_TTL_MS
    const seen = ((await this.store.get<[string, number][]>('nonces')) ?? []).filter(([, ts]) => t - ts < NONCE_TTL_MS);
    if (seen.some(([n]) => n === m.nonce)) { await this.recordFail(); this.fail(s, 'REPLAY'); return; }
    seen.push([m.nonce, t]);
    await this.store.put('nonces', seen.slice(-200));

    if (a.role === 'tv') {
      let st;
      try { st = await this.policy.peek(this.roomId); } catch { this.fail(s, 'BAD_AUTH'); return; }
      if (st.revoked) { this.fail(s, 'REVOKED'); return; }
      const gen = await this.store.get<number>('gen');
      if (gen === undefined) await this.store.put('gen', st.resetGen);
      else if (gen !== st.resetGen) { await this.applyReset(st.resetGen); for (const ph of this.phones()) this.kick(ph, 'RESET'); }
      const stored = await this.store.get<string>('tvPub');
      if (stored && stored !== pub) return bad();
      if (!stored) await this.store.put('tvPub', pub);
      try { await this.policy.tvAuthed(this.roomId, t); } catch { /* hien dien chua ghi duoc: khong chan TV */ }
      this.lastCheck = t;
      const old = this.tvSock();
      s.setAtt({ ...a, authed: true, deviceId: m.deviceId });
      if (old && old !== s) { try { old.close(1000, 'replaced'); } catch { /* đã đóng */ } }
      this.sendCtl(s, { kind: 'ready', role: 'tv', phones: this.phones().length });
      for (const ph of this.phones()) this.sendCtl(ph, { kind: 'peer', tv: 'online' });
      for (const ph of this.phones()) this.sendCtl(s, { kind: 'open', sid: ph.att().sid, device: ph.att().deviceId });
      return;
    }
    // điện thoại: cần gói trả phí (kiểm SAU khi xác thực để người lạ không dò được trạng thái gói)
    let dec: 'ok' | 'plan' | 'revoked' = 'plan'; // loi D1 => dong (an toan)
    try { dec = await this.policy.phoneDecision(this.roomId, t); } catch { dec = 'plan'; }
    if (dec === 'revoked') { this.fail(s, 'REVOKED'); return; }
    if (dec === 'plan') { this.fail(s, 'PLAN_REQUIRED'); return; }
    if (this.phones().length >= MAX_PHONES) { this.fail(s, 'ROOM_FULL'); return; }
    const sid = this.rand();
    s.setAtt({ ...a, authed: true, deviceId: m.deviceId, sid });
    const tv = this.tvSock();
    this.sendCtl(s, { kind: 'ready', role: 'phone', tv: tv ? 'online' : 'offline' });
    if (tv) this.sendCtl(tv, { kind: 'open', sid, device: m.deviceId });
  }

  onClose(s: Sock): void {
    const a = s.att();
    if (!a.authed) return;
    if (a.role === 'tv') {
      if (this.tvSock()) return; // đã có socket TV mới thay thế
      void this.policy.tvOffline(this.roomId, this.now()).catch(() => undefined);
      for (const ph of this.phones()) this.sendCtl(ph, { kind: 'peer', tv: 'offline' });
    } else {
      const tv = this.tvSock(); if (tv && a.sid) this.sendCtl(tv, { kind: 'close', sid: a.sid });
    }
  }

  /** Đóng socket chưa xác thực quá hạn (gọi từ alarm của DO). Trả số socket đã đóng. */
  expireUnauthed(timeoutMs: number): number {
    let n = 0; const t = this.now();
    for (const x of this.socks()) { const a = x.att(); if (!a.authed && t - a.bornAt > timeoutMs) { try { x.close(1008, 'AUTH_TIMEOUT'); } catch { /* đã đóng */ } n++; } }
    return n;
  }
}
export { bytesToB64 };
