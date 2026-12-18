/**
 * TOTP (RFC 6238) for authenticator apps: HMAC-SHA1, 30 s steps, 6 digits.
 * These are the defaults every authenticator app supports.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const STEP_S = 30;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('invalid base32 character');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 160-bit secret, as RFC 4226 recommends. */
export function generateSecret(): string {
  return base32Encode(randomBytes(20));
}

export function stepAt(ms: number): number {
  return Math.floor(ms / 1000 / STEP_S);
}

export function codeForStep(key: Buffer, step: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', key).update(msg).digest();
  const off = h[h.length - 1]! & 0x0f;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/**
 * Check a code against the current step ±`window` (clock drift).
 * Returns the matched step (store it and pass as `afterStep` next time to block replay), or null.
 */
export function verifyTotp(
  secretB32: string,
  code: string,
  opts: { now?: number; window?: number; afterStep?: number } = {},
): number | null {
  const c = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const key = base32Decode(secretB32);
  const current = stepAt(opts.now ?? Date.now());
  const window = opts.window ?? 1;
  let matched: number | null = null;
  // check every candidate (no early exit) so timing doesn't reveal which step matched
  for (let s = current - window; s <= current + window; s++) {
    const ok = timingSafeEqual(Buffer.from(codeForStep(key, s)), Buffer.from(c));
    if (ok && matched === null) matched = s;
  }
  if (matched === null) return null;
  if (opts.afterStep !== undefined && matched <= opts.afterStep) return null; // replay
  return matched;
}

export function otpauthUri(secretB32: string, account = 'solar', issuer = 'Solar Monitor'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const q = new URLSearchParams({ secret: secretB32, issuer, algorithm: 'SHA1', digits: '6', period: String(STEP_S) });
  return `otpauth://totp/${label}?${q}`;
}
