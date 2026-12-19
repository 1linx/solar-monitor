import Database from 'better-sqlite3';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../collector/db.ts';
import { INSERT_READING_SQL, READING_COLUMNS, type Reading } from '../collector/schema.ts';
import { londonMidnight } from '../src/lib/london.ts';
import { dayEnergy } from '../src/lib/server/energy.ts';
import { daySummary, flowSeries } from '../src/lib/server/today.ts';

const HOUR = 3_600_000;
const DAY = '2026-06-10';
const MID = londonMidnight(DAY);

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  migrate(db, join(import.meta.dirname, '..', 'migrations'));
});

function reading(ts: number, over: Partial<Reading> = {}) {
  const r = Object.fromEntries(Object.keys(READING_COLUMNS).map((k) => [k, 0])) as Reading;
  db.prepare(INSERT_READING_SQL).run({ ...r, ts, ...over });
}

describe('dayEnergy', () => {
  it('works out home use from the AC-side balance of the counters', () => {
    const e = dayEnergy({ e_pv_day_1: 8, e_pv_day_2: 2.04, e_inv_day: 9, e_import_day: 3, e_export_day: 1.5, e_rec_day: 0.5, e_chg_day: 4, e_dischg_day: 3.2 });
    expect(e).toMatchObject({ pvKwh: 10, loadKwh: 10, importKwh: 3, exportKwh: 1.5, chargeKwh: 4, dischargeKwh: 3.2 });
    expect(e.selfSufficiency).toBeCloseTo(0.7);
  });

  it('treats missing counters as zero and has no self-sufficiency without use', () => {
    expect(dayEnergy({})).toMatchObject({ pvKwh: 0, loadKwh: 0, selfSufficiency: null });
  });
});

describe('flowSeries', () => {
  it('returns the day of 5-minute buckets with negatives clamped to zero', () => {
    const ins = db.prepare(
      'INSERT INTO readings_5min (ts, samples, p_pv, p_discharge, p_import, p_load, p_charge, p_export, soc) VALUES (?, 30, ?, ?, ?, ?, ?, ?, ?)',
    );
    ins.run(MID + 12 * HOUR, 3000, 0, -4, 1200, 1500, 296, 81);
    ins.run(MID - HOUR, 1, 1, 1, 1, 1, 1, 1); // the day before
    const s = flowSeries(db, DAY);
    expect(s.bucketMs).toBe(300_000);
    expect(s.points).toEqual([{ ts: MID + 12 * HOUR, pv: 3000, discharge: 0, import: 0, load: 1200, charge: 1500, export: 296, soc: 81 }]);
  });

  it('falls back to hourly buckets', () => {
    db.prepare('INSERT INTO readings_1h (ts, samples, p_load, soc) VALUES (?, 360, 400, NULL)').run(MID + 2 * HOUR);
    const s = flowSeries(db, DAY);
    expect(s.bucketMs).toBe(HOUR);
    expect(s.points[0]).toMatchObject({ load: 400, pv: 0, soc: null });
  });
});

describe('daySummary', () => {
  const daily = () =>
    db
      .prepare('INSERT INTO readings_daily (day, ts, samples, soc_min, soc_max, e_pv_day_1, e_import_day, e_inv_day) VALUES (?, ?, 100, 22, 97, 5, 1, 4)')
      .run(DAY, MID);

  it("uses the day's rollup for past days", () => {
    daily();
    reading(MID + 20 * HOUR, { e_pv_day_1: 9 }); // ignored: not today
    const s = daySummary(db, DAY, false);
    expect(s).toMatchObject({ source: 'daily', socMin: 22, socMax: 97 });
    expect(s.energy).toMatchObject({ pvKwh: 5, loadKwh: 5, importKwh: 1 });
  });

  it("prefers the latest reading's counters for today, keeping the rollup's battery range", () => {
    daily();
    reading(MID + 9 * HOUR, { e_pv_day_1: 6 });
    reading(MID + 10 * HOUR, { e_pv_day_1: 7 });
    const s = daySummary(db, DAY, true);
    expect(s.source).toBe('live');
    expect(s.energy?.pvKwh).toBe(7);
    expect(s.socMin).toBe(22);
  });

  it("doesn't use yesterday's last reading as today's counters", () => {
    reading(MID - 60_000, { e_pv_day_1: 12 });
    expect(daySummary(db, DAY, true)).toMatchObject({ energy: null, source: null });
  });
});
