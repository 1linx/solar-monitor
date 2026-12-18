import { describe, expect, it } from 'vitest';
import {
  clearFailures,
  createSession,
  hashPassword,
  loginBlocked,
  recordFailure,
  resetThrottle,
  safeEqual,
  sessionCookieName,
  sessionKey,
  verifyPassword,
  verifySession,
} from '../src/lib/server/auth.ts';

describe('passwords', () => {
  const h = hashPassword('correct horse battery', 2 ** 12);
  it('verifies the right password only', () => {
    expect(verifyPassword('correct horse battery', h)).toBe(true);
    expect(verifyPassword('correct horse batterz', h)).toBe(false);
    expect(verifyPassword('', h)).toBe(false);
  });
  it('uses a compose-safe format (no $)', () => {
    expect(h).toMatch(/^scrypt:4096:8:1:[\w-]+:[\w-]+$/);
  });
  it('rejects malformed hashes', () => {
    expect(verifyPassword('x', 'bcrypt$whatever')).toBe(false);
  });
});

describe('sessions', () => {
  const secret = 'test-secret';
  it('accepts its own unexpired token', () => {
    expect(verifySession(createSession(secret, 1), secret)).toBe(true);
  });
  it('rejects expiry, tampering, wrong secret and junk', () => {
    const t = createSession(secret, 1, Date.now() - 2 * 86_400_000);
    expect(verifySession(t, secret)).toBe(false);
    const good = createSession(secret, 1);
    const [p, s] = good.split('.');
    const forged = Buffer.from(JSON.stringify({ v: 1, exp: Date.now() + 1e12 })).toString('base64url');
    expect(verifySession(`${forged}.${s}`, secret)).toBe(false);
    expect(verifySession(`${p}.${s}x`, secret)).toBe(false);
    expect(verifySession(good, 'other-secret')).toBe(false);
    expect(verifySession(undefined, secret)).toBe(false);
    expect(verifySession('nonsense', secret)).toBe(false);
  });
});

describe('session binding', () => {
  it('a password or TOTP change invalidates existing sessions', () => {
    const k1 = sessionKey('s'.repeat(32), 'hashA', 'TOTPA');
    const token = createSession(k1, 1);
    expect(verifySession(token, sessionKey('s'.repeat(32), 'hashA', 'TOTPA'))).toBe(true);
    expect(verifySession(token, sessionKey('s'.repeat(32), 'hashB', 'TOTPA'))).toBe(false);
    expect(verifySession(token, sessionKey('s'.repeat(32), 'hashA', 'TOTPB'))).toBe(false);
    expect(verifySession(token, sessionKey('t'.repeat(32), 'hashA', 'TOTPA'))).toBe(false);
  });
  it('uses a __Host- cookie on https only', () => {
    expect(sessionCookieName(true)).toBe('__Host-solar_session');
    expect(sessionCookieName(false)).toBe('solar_session');
  });
});

describe('login throttle', () => {
  it('caps failures globally across many IPs', () => {
    resetThrottle();
    for (let i = 0; i < 20; i++) recordFailure(`198.51.100.${i}`);
    expect(loginBlocked('192.0.2.1')).toBeGreaterThan(0);
    resetThrottle();
    expect(loginBlocked('192.0.2.1')).toBe(0);
  });

  it('blocks after 5 failures and clears on success', () => {
    resetThrottle();
    const ip = '203.0.113.9';
    for (let i = 0; i < 4; i++) recordFailure(ip);
    expect(loginBlocked(ip)).toBe(0);
    recordFailure(ip);
    expect(loginBlocked(ip)).toBeGreaterThan(0);
    clearFailures(ip);
    expect(loginBlocked(ip)).toBe(0);
  });
});

it('safeEqual compares exactly', () => {
  expect(safeEqual('abc', 'abc')).toBe(true);
  expect(safeEqual('abc', 'abd')).toBe(false);
  expect(safeEqual('abc', 'abcd')).toBe(false);
});
