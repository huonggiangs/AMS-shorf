const enc = new TextEncoder();
export function b64ToBytes(s: string): Uint8Array {
  const n = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(n + '='.repeat((4 - (n.length % 4)) % 4));
  const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out;
}
export function bytesToB64(b: Uint8Array): string { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); }

/** Kiểm chữ ký ECDSA P-256/SHA-256 dạng P1363 (64 byte r‖s, đúng WebCrypto/TV Kotlin) với khóa công khai raw 65 byte. */
export async function verifyEcdsa(pubRaw: Uint8Array, msg: string, sig: Uint8Array): Promise<boolean> {
  try {
    if (pubRaw.length !== 65 || pubRaw[0] !== 4 || sig.length !== 64) return false;
    const key = await crypto.subtle.importKey('raw', pubRaw, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, enc.encode(msg));
  } catch { return false; }
}
