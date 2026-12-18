import { describe, expect, it } from 'vitest';
import { READING_COLUMNS, validateReading } from '../collector/schema.ts';
import { readFileSync } from 'node:fs';

const good = Object.fromEntries(Object.keys(READING_COLUMNS).map((k) => [k, 1])) as Record<string, number | null>;
good.ts = Date.now();

describe('validateReading', () => {
  it('accepts a complete row and nulls in nullable columns', () => {
    expect(typeof validateReading(good)).toBe('object');
    expect(typeof validateReading({ ...good, v_pv_1: null, fault_code: null })).toBe('object');
  });
  it('rejects bad input', () => {
    expect(validateReading({ ...good, soc: null })).toMatch(/soc is required/);
    expect(validateReading({ ...good, soc: 1.5 })).toMatch(/integer/);
    expect(validateReading({ ...good, p_pv: '100' })).toMatch(/finite number/);
    expect(validateReading({ ...good, evil: 1 })).toMatch(/unknown column/);
    expect(validateReading({ ...good, ts: 1000 })).toMatch(/out of range/);
    expect(validateReading([1])).toBe('not an object');
  });
  it('matches the migration exactly', () => {
    const sql = readFileSync('migrations/001_readings.sql', 'utf8');
    const block = sql.slice(sql.indexOf('CREATE TABLE readings'), sql.indexOf(') STRICT;'));
    const cols = [...block.matchAll(/^\s+([a-z_0-9]+)\s+(INTEGER|REAL)/gm)].map((m) => m[1]);
    expect(cols).toEqual(Object.keys(READING_COLUMNS));
  });
});
