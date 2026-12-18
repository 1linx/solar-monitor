/**
 * Single-user auth: one password (scrypt hash in APP_PASSWORD_HASH), stateless signed session cookie.
 * Hash format: scrypt:N:r:p:<salt b64url>:<hash b64url>  (no "$", so it survives docker-compose env files)
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const KEYLEN = 32;

export function hashPassword(password: string, N = 2 ** 15, r = 8, p = 1): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEYLEN, { N, r, p, maxmem: 128 * N * r * 2 });
  return ['scrypt', N, r, p, salt.toString('base64url'), hash.toString('base64url')].join(':');
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const N = Number(n);
  const expected = Buffer.from(hashB64, 'base64url');
  const actual = scryptSync(password, Buffer.from(saltB64, 'base64url'), expected.length, {
    N,
    r: Number(r),
    p: Number(p),
    maxmem: 128 * N * Number(r) * 2,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Constant-time string compare (for the ingest bearer token). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

const sign = (data: string, secret: string) => createHmac('sha256', secret).update(data).digest('base64url');

/**
 * The key sessions are signed with. It mixes in the password hash and TOTP secret, so changing either
 * (or SESSION_SECRET) invalidates every existing session: "sign out all devices" for free.
 */
export function sessionKey(sessionSecret: string, passwordHash: string, totpSecret: string): string {
  return createHmac('sha256', sessionSecret).update(`v1|${passwordHash}|${totpSecret}`).digest('base64url');
}

export function createSession(secret: string, days: number, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ v: 1, exp: now + days * 86_400_000 })).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

export function verifySession(token: string | undefined, secret: string, now = Date.now()): boolean {
  if (!token) return false;
  const [payload, sig] = token.split('.');
  if (!payload || !sig || !safeEqual(sig, sign(payload, secret))) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { exp: number };
    return typeof exp === 'number' && exp > now;
  } catch {
    return false;
  }
}

/**
 * Login throttle, in memory (it resets on restart, which is fine for one user):
 *  - per IP: 5 failures per 15 minutes
 *  - global: 20 failures per hour from all IPs together, against distributed guessing.
 *    An attacker could use this to block *new* logins for a while; existing sessions are unaffected.
 */
const IP_WINDOW_MS = 15 * 60_000;
const IP_MAX = 5;
const GLOBAL_WINDOW_MS = 60 * 60_000;
const GLOBAL_MAX = 20;
const failures = new Map<string, number[]>();
let globalFailures: number[] = [];

/** Minutes until login is allowed again, or 0. */
export function loginBlocked(ip: string, now = Date.now()): number {
  const recent = (failures.get(ip) ?? []).filter((t) => now - t < IP_WINDOW_MS);
  failures.set(ip, recent);
  globalFailures = globalFailures.filter((t) => now - t < GLOBAL_WINDOW_MS);
  const ipWait = recent.length >= IP_MAX ? recent[0]! + IP_WINDOW_MS - now : 0;
  const globalWait = globalFailures.length >= GLOBAL_MAX ? globalFailures[0]! + GLOBAL_WINDOW_MS - now : 0;
  const wait = Math.max(ipWait, globalWait);
  return wait > 0 ? Math.ceil(wait / 60_000) : 0;
}

export function recordFailure(ip: string, now = Date.now()) {
  failures.set(ip, [...(failures.get(ip) ?? []), now]);
  globalFailures.push(now);
}

export function clearFailures(ip: string) {
  failures.delete(ip);
}

/** Test helper. */
export function resetThrottle() {
  failures.clear();
  globalFailures = [];
}

/** `__Host-` cookies can't be set by subdomains or over http. Only usable on https. */
export const sessionCookieName = (https: boolean) => (https ? '__Host-solar_session' : 'solar_session');

