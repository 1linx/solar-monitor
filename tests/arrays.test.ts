import Database from 'better-sqlite3';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../collector/db.ts';
import { INSERT_READING_SQL, READING_COLUMNS, type Reading } from '../collector/schema.ts';
import { londonMidnight } from '../src/lib/london.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = '2026-06-10'; // BST
const MID = londonMidnight(DAY);
// A = 12 × 405 W = 4.86 kWp, B = 4 × 405 W = 1.62 kWp
const KWP_A = 4.86;
const KWP_B = 1.62;

/** arrays.ts reads PV1_ARRAY/PV2_ARRAY at import: load a fresh copy per mapping. */
async function load(pv1: 'A' | 'B') {
  vi.stubEnv('PV1_ARRAY', pv1);
  vi.stubEnv('PV2_ARRAY', pv1 === 'A' ? 'B' : 'A');
  vi.resetModules();
  return import('../src/lib/server/arrays.ts');
}

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  migrate(db, join(import.meta.dirname, '..', 'migrations'));
});
afterEach(() => vi.unstubAllEnvs());

function bucket(ts: number, p1: number | null, p2: number | null) {
  db.prepare('INSERT INTO readings_5min (ts, samples, p_pv_1, p_pv_2) VALUES (?, 30, ?, ?)').run(ts, p1, p2);
}
function reading(ts: number, over: Partial<Reading> = {}) {
  const r = Object.fromEntries(Object.keys(READING_COLUMNS).map((k) => [k, 0])) as Reading;
  db.prepare(INSERT_READING_SQL).run({ ...r, ts, ...over });
}

describe('daySeries', () => {
  it('normalises each input by its array kWp and maps PV1/PV2 to A/B', async () => {
    const { daySeries } = await load('A');
    bucket(MID + 12 * HOUR, 2430, 810); // both 500 W/kWp
    bucket(MID + 12 * HOUR + 5 * MIN, -5, null); // negative noise clamps to 0, null stays null
    bucket(MID - 5 * MIN, 999, 999); // previous day: excluded
    const s = daySeries(db, DAY);
    expect(s.bucketMs).toBe(5 * MIN);
    expect(s.points).toHaveLength(2);
    expect(s.points[0]!.a).toBeCloseTo(2430 / KWP_A);
    expect(s.points[0]!.b).toBeCloseTo(810 / KWP_B);
    expect(s.points[1]).toMatchObject({ a: 0, b: null });
  });

  it('swaps when PV1 is array B', async () => {
    const { daySeries } = await load('B');
    bucket(MID + 12 * HOUR, 810, 2430);
    const p = daySeries(db, DAY).points[0]!;
    expect(p.a).toBeCloseTo(2430 / KWP_A);
    expect(p.b).toBeCloseTo(810 / KWP_B);
  });

  it('falls back to hourly buckets once 5-minute data has been pruned', async () => {
    const { daySeries } = await load('A');
    db.prepare('INSERT INTO readings_1h (ts, samples, p_pv_1, p_pv_2) VALUES (?, 360, ?, ?)').run(MID + 13 * HOUR, 1000, 100);
    const s = daySeries(db, DAY);
    expect(s.bucketMs).toBe(HOUR);
    expect(s.points).toHaveLength(1);
  });
});

describe('dayStats', () => {
  it('prefers the inverter day counters and works out shares and peaks', async () => {
    const { daySeries, dayStats } = await load('A');
    bucket(MID + 11 * HOUR, 1000, 300);
    bucket(MID + 13 * HOUR, 2000, 100);
    db.prepare("INSERT INTO readings_daily (day, ts, samples, e_pv_day_1, e_pv_day_2) VALUES (?, ?, 100, 12, 3)").run(DAY, MID);
    const s = daySeries(db, DAY);
    const st = dayStats(db, DAY, s.points, s.bucketMs);
    expect(st.A).toMatchObject({ kwh: 12, source: 'counter', peakAt: MID + 13 * HOUR });
    expect(st.A.kwhPerKwp).toBeCloseTo(12 / KWP_A);
    expect(st.A.peakWPerKwp).toBeCloseTo(2000 / KWP_A);
    expect(st.B).toMatchObject({ kwh: 3, peakAt: MID + 11 * HOUR });
    expect(st.A.share).toBeCloseTo(0.8);
    expect(st.B.share).toBeCloseTo(0.2);
  });

  it('integrates power when the counters are missing', async () => {
    const { daySeries, dayStats } = await load('A');
    for (let i = 0; i < 12; i++) bucket(MID + 12 * HOUR + i * 5 * MIN, 1200, 0); // 1.2 kW for an hour
    const s = daySeries(db, DAY);
    const st = dayStats(db, DAY, s.points, s.bucketMs);
    expect(st.A.source).toBe('integrated');
    expect(st.A.kwh).toBeCloseTo(1.2);
    expect(st.B.kwh).toBe(0);
    expect(st.B.peakAt).toBeNull(); // no output means no peak time
  });

  it('reports nothing for an empty day', async () => {
    const { dayStats } = await load('A');
    expect(dayStats(db, DAY, [], 5 * MIN).A).toMatchObject({ kwh: null, share: null, source: null });
  });
});

describe('dailyYields', () => {
  it('returns kWh/kWp per day in the window', async () => {
    const { dailyYields } = await load('A');
    const ins = db.prepare('INSERT INTO readings_daily (day, ts, samples, e_pv_day_1, e_pv_day_2) VALUES (?, ?, 1, ?, ?)');
    ins.run('2026-06-08', londonMidnight('2026-06-08'), 9.72, 1.62);
    ins.run(DAY, MID, 4.86, null);
    ins.run('2026-05-01', londonMidnight('2026-05-01'), 1, 1); // outside 3 days
    const y = dailyYields(db, DAY, 3);
    expect(y.map((d) => d.day)).toEqual(['2026-06-08', DAY]);
    expect(y[0]!.a).toBeCloseTo(2);
    expect(y[0]!.b).toBeCloseTo(1);
    expect(y[1]).toMatchObject({ a: 1, b: null });
  });
});

describe('mappingCheck', () => {
  it('flags a swap when the lifetime totals only make sense the other way round', async () => {
    const { mappingCheck } = await load('A');
    reading(MID, { e_pv_all_1: 2888, e_pv_all_2: 13511 });
    const c = mappingCheck(db, MID + 12 * HOUR);
    expect(c.ratioAsConfigured).toBeCloseTo(14.0, 0);
    expect(c.ratioIfSwapped).toBeCloseTo(1.56, 1);
    expect(c.looksSwapped).toBe(true);
  });

  it('is happy once the config matches', async () => {
    const { mappingCheck } = await load('B');
    reading(MID, { e_pv_all_1: 2888, e_pv_all_2: 13511 });
    expect(mappingCheck(db, MID + 12 * HOUR).looksSwapped).toBe(false);
  });

  it("doesn't judge when the evidence is mild", async () => {
    const { mappingCheck } = await load('A');
    reading(MID, { e_pv_all_1: 4000, e_pv_all_2: 1000 }); // 1.3× apart as configured, 6.7× if swapped
    expect(mappingCheck(db, MID + 12 * HOUR).looksSwapped).toBe(false);
  });

  it('finds the production-weighted centre of the day per input', async () => {
    const { mappingCheck } = await load('A');
    // PV1 produces 09:00–11:00, PV2 13:00–15:00 (BST), 1 kW each: ~2 kWh each, enough to count.
    for (let m = 0; m < 120; m += 5) {
      bucket(MID + 9 * HOUR + m * MIN, 1000, 0);
      bucket(MID + 13 * HOUR + m * MIN, 0, 1000);
    }
    const c = mappingCheck(db, MID + 20 * HOUR);
    expect(c.centre.pv1).toBeCloseTo(10 * 60, 0);
    expect(c.centre.pv2).toBeCloseTo(14 * 60, 0);
    expect(c.lifetime).toBeNull();
  });

  it('needs enough energy before showing a centre time', async () => {
    const { mappingCheck } = await load('A');
    bucket(MID + 12 * HOUR, 100, 100);
    expect(mappingCheck(db, MID + 20 * HOUR).centre).toEqual({ pv1: null, pv2: null });
  });
});
