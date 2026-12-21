import Database from 'better-sqlite3';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../collector/db.ts';
import { INSERT_READING_SQL, READING_COLUMNS, type Reading } from '../collector/schema.ts';
import { londonDay, londonMidnight, londonTime } from '../src/lib/london.ts';
import { parseLocal, pastEvents, periodReport, presetRange, toLocal } from '../src/lib/server/history.ts';

const MIN = 60_000;
const HOUR = 3_600_000;

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  migrate(db, join(import.meta.dirname, '..', 'migrations'));
});

function reading(ts: number, over: Partial<Reading> = {}) {
  const r = Object.fromEntries(Object.keys(READING_COLUMNS).map((k) => [k, 0])) as Reading;
  db.prepare(INSERT_READING_SQL).run({ ...r, ts, ...over });
}

/** Raw readings every 10 s over [from, to). */
function steady(from: number, to: number, over: Partial<Reading>) {
  for (let t = from; t < to; t += 10_000) reading(t, over);
}

describe('periodReport from raw readings', () => {
  const S = londonTime('2026-12-15', '17:00'); // a Tuesday
  const E = S + HOUR;

  it('integrates a Saving Session hour run from the battery, split by source', () => {
    // 600 W home, 500 W of it from the battery and 100 W from the grid.
    steady(S - 5 * MIN, E + 5 * MIN, { p_load: 600, p_discharge: 500, p_import: 100, soc: 80 });
    const r = periodReport(db, S, E, E + HOUR);
    expect(r.coverage).toBeCloseTo(1, 3);
    expect(r.resolution).toEqual(['raw']);
    expect(r.flows.load).toBeCloseTo(0.6, 3);
    expect(r.flows.batteryToHome).toBeCloseTo(0.5, 3);
    expect(r.flows.gridToHome).toBeCloseTo(0.1, 3);
    expect(r.flows.solarToHome).toBe(0);
    expect(r.flows.import).toBeCloseTo(0.1, 3);
    expect(r.selfSufficiency).toBeCloseTo(5 / 6, 3);
    expect(r.avgLoadW).toBeCloseTo(600, 0);
  });

  it('puts solar first, then battery, then grid, and splits charging and export the same way', () => {
    // 2 kW solar: 1 kW home, 0.6 kW battery, 0.4 kW export. Plus 0.5 kW grid charging.
    steady(S, E, { p_pv: 2000, p_pv_1: 1500, p_pv_2: 500, p_load: 1000, p_charge: 1100, p_import: 500, p_export: 400 });
    const f = periodReport(db, S, E, E).flows;
    expect(f.solarToHome).toBeCloseTo(1, 3);
    expect(f.solarToBattery).toBeCloseTo(1, 3);
    expect(f.gridToBattery).toBeCloseTo(0.1, 3);
    expect(f.gridToHome).toBe(0);
    expect(f.pv1).toBeCloseTo(1.5, 3);
    expect(f.pv2).toBeCloseTo(0.5, 3);
    expect(f.solarToGrid).toBe(0); // all solar used before export: the export came from the battery
    expect(f.batteryToGrid).toBeCloseTo(0.4, 3);
  });

  it('does not bridge gaps in the readings, and reports the coverage', () => {
    steady(S, S + 30 * MIN, { p_load: 1000 });
    steady(S + 45 * MIN, E, { p_load: 1000 });
    const r = periodReport(db, S, E, E);
    expect(r.coverage).toBeCloseTo(0.75, 2);
    expect(r.flows.load).toBeCloseTo(0.75, 2);
    expect(r.avgLoadW).toBeCloseTo(1000, 0);
  });

  it('tracks battery level, and peak use', () => {
    steady(S, S + 30 * MIN, { soc: 90, p_load: 300 });
    reading(S + 30 * MIN, { soc: 70, p_load: 2500 });
    steady(S + 30 * MIN + 10_000, E, { soc: 60, p_load: 300 });
    const r = periodReport(db, S, E, E);
    expect(r.soc).toEqual({ start: 90, end: 60, min: 60, max: 90 });
    expect(r.peakLoadW).toBe(2500);
  });

  it('only counts up to now for a period still running', () => {
    steady(S, S + 20 * MIN, { p_load: 600 });
    const r = periodReport(db, S, E, S + 20 * MIN);
    expect(r.until).toBe(S + 20 * MIN);
    expect(r.coverage).toBeCloseTo(1, 2);
    expect(r.meter).toBeNull();
    expect(r.usual).toBeNull();
  });

  it('compares with the same time on previous days of the same kind', () => {
    // Previous weekdays: 1 kW import at 17:00–18:00. The weekend in between is different, and skipped.
    let day = '2026-12-15';
    for (let i = 0; i < 14; i++) {
      day = londonDay(londonMidnight(day) - 12 * HOUR);
      const t = londonTime(day, '17:00');
      const wd = new Date(t).getUTCDay();
      steady(t, t + HOUR, wd === 0 || wd === 6 ? { p_load: 3000, p_import: 3000 } : { p_load: 1000, p_import: 1000 });
    }
    steady(S, E, { p_load: 600, p_import: 100, p_discharge: 500 });
    const r = periodReport(db, S, E, E + HOUR);
    expect(r.usual).toMatchObject({ days: 10, kind: 'weekdays' });
    expect(r.usual!.importKwh).toBeCloseTo(1, 2);
    expect(r.usual!.loadKwh).toBeCloseTo(1, 2);
  });
});

describe('periodReport from rollups', () => {
  it('uses hourly buckets, then 5-minute, then raw, pro-rating partial buckets', () => {
    const T = londonTime('2026-12-01', '00:00');
    const ins1h = db.prepare('INSERT INTO readings_1h (ts, samples, p_load, soc, soc_min, soc_max, p_load_max) VALUES (?, 360, 1000, 50, 40, 60, 3000)');
    const ins5 = db.prepare('INSERT INTO readings_5min (ts, samples, p_load, soc, soc_min, soc_max, p_load_max) VALUES (?, 30, 2000, 50, 45, 55, 2500)');
    for (let h = 0; h < 2; h++) ins1h.run(T + h * HOUR);
    for (let m = 0; m < 12; m++) ins5.run(T + 2 * HOUR + m * 5 * MIN);
    steady(T + 3 * HOUR, T + 4 * HOUR, { p_load: 4000, soc: 70 });

    // From 00:30: half an hour bucket (0.5 kWh) + 1 h (1) + 1 h at 2 kW (2) + 1 h at 4 kW (4).
    const r = periodReport(db, T + 30 * MIN, T + 4 * HOUR, T + 5 * HOUR);
    expect(r.resolution).toEqual(['raw', '5min', '1h']);
    expect(r.flows.load).toBeCloseTo(7.5, 2);
    expect(r.coverage).toBeCloseTo(1, 2);
    expect(r.soc.min).toBe(40); // the whole 01:00 bucket's minimum
    expect(r.peakLoadW).toBe(4000);
  });
});

describe('meter and counters', () => {
  it('sums the smart meter half-hours for an aligned period', () => {
    const S = londonTime('2026-12-15', '17:00');
    const ins = db.prepare('INSERT INTO octopus_halfhours (direction, ts, kwh, pence) VALUES (?, ?, ?, ?)');
    ins.run('import', S, 0.05, 1.3);
    ins.run('import', S + 30 * MIN, 0.07, 1.8);
    ins.run('import', S + HOUR, 9, 9); // outside
    const r = periodReport(db, S, S + HOUR, S + 2 * HOUR);
    expect(r.meter).toMatchObject({ slots: 2, received: 2, exportKwh: null });
    expect(r.meter!.importKwh).toBeCloseTo(0.12);
    expect(r.meter!.importPence).toBeCloseTo(3.1);
    expect(periodReport(db, S + 10 * MIN, S + HOUR, S + 2 * HOUR).meter).toBeNull();
  });

  it('shows the inverter counters for whole days', () => {
    const d1 = '2026-12-14', d2 = '2026-12-15';
    const ins = db.prepare('INSERT INTO readings_daily (day, ts, samples, e_pv_day_1, e_inv_day, e_import_day) VALUES (?, ?, 100, ?, ?, ?)');
    ins.run(d1, londonMidnight(d1), 2, 5, 1);
    ins.run(d2, londonMidnight(d2), 3, 6, 2);
    const to = londonMidnight('2026-12-16');
    const r = periodReport(db, londonMidnight(d1), to, to + HOUR);
    expect(r.counters).toMatchObject({ days: 2, pvKwh: 5, importKwh: 3, loadKwh: 14 });
    expect(periodReport(db, londonMidnight(d1) + HOUR, to, to + HOUR).counters).toBeNull();
  });
});

describe('choosing the period', () => {
  it('lists Octoplus events you took part in that have started', () => {
    const now = londonTime('2026-12-20', '12:00');
    const ins = db.prepare(
      'INSERT INTO octopus_events (code, campaign, name, start_at, end_at, participant, updated_at, gone_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
    );
    ins.run('a', 'saving_session', 'x', now - 2 * HOUR, now - HOUR, 1, null);
    ins.run('b', 'happy_hour', 'x', now + HOUR, now + 2 * HOUR, 1, null); // future
    ins.run('c', 'free_electricity', 'x', now - 5 * HOUR, now - 4 * HOUR, 0, null); // not joined
    ins.run('d', 'happy_hour', 'x', now - 9 * HOUR, now - 8 * HOUR, 1, now); // cancelled
    const ev = pastEvents(db, now);
    expect(ev.map((e) => e.code)).toEqual(['a']);
    expect(ev[0]!.title).toMatch(/^Saving Session: Sun 20 Dec, 10:00–11:00$/);
  });

  it('works out preset ranges in London time', () => {
    const now = londonTime('2026-03-31', '10:00'); // just after the clocks went forward
    expect(presetRange('yesterday', now)).toEqual({ from: londonMidnight('2026-03-30'), to: londonMidnight('2026-03-31') });
    expect(presetRange('week', now).from).toBe(londonMidnight('2026-03-25'));
    expect(presetRange('last-month', now)).toEqual({ from: londonMidnight('2026-02-01'), to: londonMidnight('2026-03-01') });
    expect(presetRange('year', now).from).toBe(londonMidnight('2026-01-01'));
  });

  it('parses datetime-local values as London time and rejects nonsense', () => {
    const t = parseLocal('2026-07-01T17:30');
    expect(t).toBe(Date.UTC(2026, 6, 1, 16, 30));
    expect(toLocal(t)).toBe('2026-07-01T17:30');
    expect(parseLocal('2026-02-31T10:00')).toBeNaN();
    expect(parseLocal('2026-07-01T25:00')).toBeNaN();
    expect(parseLocal('yesterday')).toBeNaN();
    expect(parseLocal(null)).toBeNaN();
  });
});
