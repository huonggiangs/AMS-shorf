// Giao thuc "Dieu khien" (relay mu) trong AMS: xem docs/CONTROL-RELAY.md. Relay chi chuyen byte da ma hoa dau-cuoi, khong doc noi dung.
// Cung giao thuc voi Mindo (docs/PROTOCOL.md + docs/CLOUD-TRANSPORT.md o repo chanvideotv).
export const MAX_FRAME = 64 * 1024;          // khung ứng dụng tối đa (khớp PROTOCOL.md mục 2)
export const AUTH_WINDOW_MS = 120_000;        // lệch giờ cho phép khi xác thực
export const NONCE_TTL_MS = 5 * 60_000;       // nhớ nonce để chặn phát lại
export const AUTH_TIMEOUT_MS = 8_000;         // chưa xác thực trong thời gian này thì đóng
export const MAX_PHONES = 4;
export const PHONE_RATE_PER_SEC = 30;
export const TV_RATE_PER_SEC = 200;
export const FAIL_MAX = 10;                   // số lần xác thực sai/phòng/60 giây trước khi khóa
export const FAIL_WINDOW_MS = 60_000;
export const FAIL_LOCK_MS = 300_000;

export type Role = 'tv' | 'phone';
export type ErrorCode = 'BAD_AUTH' | 'BAD_FRAME' | 'TOO_LARGE' | 'RATE_LIMIT' | 'PLAN_REQUIRED' | 'TV_OFFLINE' | 'ROOM_FULL' | 'REPLAY' | 'BAD_ROOM' | 'REVOKED';

/** Chuỗi được ký: ràng buộc vai trò + phòng + thiết bị + thời điểm + nonce (không dùng lại được ở phòng/vai trò khác). */
export function authMessage(role: Role, roomId: string, deviceId: string, ts: number, nonce: string): string {
  return `tvnha-relay/v1|${role}|${roomId}|${deviceId}|${ts}|${nonce}`;
}

export const ROOM_RE = /^[A-Za-z0-9_-]{43}$/;  // 32 byte ngẫu nhiên, base64url
export const ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/** TV <-> relay: nhị phân [kind(0=text,1=binary)][sidLen][sid ASCII][payload]. Relay <-> điện thoại: khung thô. */
export function wrapForTv(sid: string, isText: boolean, payload: Uint8Array): Uint8Array {
  const s = new TextEncoder().encode(sid);
  const out = new Uint8Array(2 + s.length + payload.length);
  out[0] = isText ? 0 : 1; out[1] = s.length; out.set(s, 2); out.set(payload, 2 + s.length);
  return out;
}
export function unwrapFromTv(b: Uint8Array): { sid: string; isText: boolean; payload: Uint8Array } | null {
  if (b.length < 2 || (b[0] !== 0 && b[0] !== 1)) return null;
  const n = b[1]!; if (n < 1 || b.length < 2 + n) return null;
  const sid = new TextDecoder().decode(b.subarray(2, 2 + n));
  return { sid, isText: b[0] === 0, payload: b.subarray(2 + n) };
}
