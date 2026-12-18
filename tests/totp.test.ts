import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  codeForStep,
  generateSecret,
  otpauthUri,
  stepAt,
  verifyTotp,
} from '../src/lib/server/totp.ts';

// RFC 6238 Appendix B (SHA1, 8 digits, key = ASCII "12345678901234567890")
const RFC_KEY = Buffer.from('12345678901234567890');
const RFC = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
] as const;

describe('TOTP', () => {
  it.each(RFC)('matches RFC 6238 vector at T=%i', (t, expected) => {
    expect(codeForStep(RFC_KEY, stepAt(t * 1000), 8)).toBe(expected);
  });

  it('round-trips base32 (RFC 4648)', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW6YTBOI').toString()).toBe('foobar');
    expect(base32Decode('mzxw 6ytb-oi').toString()).toBe('foobar');
  });

  it('generates 160-bit secrets', () => {
    const s = generateSecret();
    expect(base32Decode(s).length).toBe(20);
    expect(s).not.toBe(generateSecret());
  });

  const secret = base32Encode(RFC_KEY);
  const now = 1_797_617_000_000;
  const code = (offsetSteps: number) => codeForStep(RFC_KEY, stepAt(now) + offsetSteps);

  it('accepts the current code and ±1 step of clock drift, nothing wider', () => {
    expect(verifyTotp(secret, code(0), { now })).toBe(stepAt(now));
    expect(verifyTotp(secret, code(-1), { now })).toBe(stepAt(now) - 1);
    expect(verifyTotp(secret, code(1), { now })).toBe(stepAt(now) + 1);
    expect(verifyTotp(secret, code(2), { now })).toBeNull();
    expect(verifyTotp(secret, code(-2), { now })).toBeNull();
  });

  it('accepts spaces, rejects junk', () => {
    const c = code(0);
    expect(verifyTotp(secret, `${c.slice(0, 3)} ${c.slice(3)}`, { now })).not.toBeNull();
    expect(verifyTotp(secret, '12345', { now })).toBeNull();
    expect(verifyTotp(secret, 'abcdef', { now })).toBeNull();
    expect(verifyTotp(secret, '', { now })).toBeNull();
  });

  it('blocks replay of a used step', () => {
    const used = verifyTotp(secret, code(0), { now })!;
    expect(verifyTotp(secret, code(0), { now, afterStep: used })).toBeNull();
    expect(verifyTotp(secret, code(-1), { now, afterStep: used })).toBeNull();
    expect(verifyTotp(secret, code(1), { now, afterStep: used })).toBe(used + 1);
  });

  it('builds a standard otpauth URI', () => {
    const u = new URL(otpauthUri('JBSWY3DPEHPK3PXP'));
    expect(u.protocol).toBe('otpauth:');
    expect(u.host).toBe('totp');
    expect(decodeURIComponent(u.pathname)).toBe('/Solar Monitor:solar');
    expect(u.searchParams.get('secret')).toBe('JBSWY3DPEHPK3PXP');
    expect(u.searchParams.get('issuer')).toBe('Solar Monitor');
    expect(u.searchParams.get('period')).toBe('30');
  });
});
