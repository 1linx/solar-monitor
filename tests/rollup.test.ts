import Database from 'better-sqlite3';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../collector/db.ts';
import { INSERT_READING_SQL, READING_COLUMNS, type Reading } from '../collector/schema.ts';
import {
  BUCKET_COLUMNS,
  DAILY_COLUMNS,
  londonDay,
  londonMidnight,
  markDirty,
  nextLondonDay,
  prune,
  retentionFromEnv,
  rollup,
} from '../src/lib/server/rollup.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function reading(ts: number, over: Partial<Reading> = {}): Reading {
  const r = Object.fromEntries(Object.keys(READING_COLUMNS).map((k) => [k, 0])) as Reading;
  return { ...r, ts, ...over };
}

let db: Database.Database;
function insert(rows: Reading[]) {
  const stmt = db.prepare(INSERT_READING_SQL);
  db.transaction(() => {
    for (const r of rows) stmt.run(r);
    markDirty(db, Math.min(...rows.map((r) => r.ts)));
  })();
}
const cols = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

beforeEach(() => {
  db = new Database(':memory:');
  migrate(db, join(import.meta.dirname, '..', 'migrations'));
});

describe('London days', () => {
  it.each([
    ['2026-01-15', Date.UTC(2026, 0, 15, 0)], // GMT
    ['2026-07-15', Date.UTC(2026, 6, 14, 23)], // BST: midnight is 23:00 UTC the day before
    ['2026-03-29', Date.UTC(2026, 2, 29, 0)], // clocks go forward at 01:00 that day
    ['2026-10-25', Date.UTC(2026, 9, 24, 23)], // clocks go back at 02:00 that day
  ])('midnight of %s', (day, expected) => {
    expect(londonMidnight(day)).toBe(expected);
    expect(londonDay(expected)).toBe(day);
    expect(londonDay(expected - 1)).not.toBe(day);
  });

  it('handles 23- and 25-hour days', () => {
    expect(londonMidnight(nextLondonDay('2026-03-29')) - londonMidnight('2026-03-29')).toBe(23 * HOUR);
    expect(londonMidnight(nextLondonDay('2026-10-25')) - londonMidnight('2026-10-25')).toBe(25 * HOUR);
    expect(nextLondonDay('2026-12-31')).toBe('2027-01-01');
  });
});

describe('schema', () => {
  it('rollup columns match the migration', () => {
    expect(cols('readings_5min')).toEqual(BUCKET_COLUMNS);
    expect(cols('readings_1h')).toEqual(BUCKET_COLUMNS);
    expect(cols('readings_daily')).toEqual(DAILY_COLUMNS);
  });
});

describe('rollup', () => {
  const day = '2026-06-10';
  const t0 = londonMidnight(day);

  it('builds 5-minute, hourly and daily summaries', () => {
    // 12:00–12:10 local, every 10 s: PV ramps 0..., SOC 50→51
    const start = t0 + 12 * HOUR;
    const rows = Array.from({ length: 60 }, (_, i) =>
      reading(start + i * 10_000, { p_pv: i * 10, soc: i < 30 ? 50 : 51, e_pv_day_1: 4 + i / 100, e_inv_all: 1000 + i / 10 }),
    );
    insert(rows);
    const r = rollup(db, start + 20 * MIN);
    expect(r.from).toBe(start);

    const five = db.prepare('SELECT * FROM readings_5min ORDER BY ts').all() as Record<string, number>[];
    expect(five.map((b) => b.ts)).toEqual([start, start + 5 * MIN]);
    expect(five[0]).toMatchObject({ samples: 30, p_pv_min: 0, p_pv_max: 290, p_pv: 145, soc: 50 });
    expect(five[1]).toMatchObject({ samples: 30, p_pv_min: 300, p_pv_max: 590, soc: 51 });

    const hour = db.prepare('SELECT * FROM readings_1h').all() as Record<string, number>[];
    expect(hour).toHaveLength(1);
    expect(hour[0]).toMatchObject({ ts: start, samples: 60, soc_min: 50, soc_max: 51, p_pv: 295 });

    const d = db.prepare('SELECT * FROM readings_daily').get() as Record<string, number | string>;
    expect(d).toMatchObject({ day, ts: t0, samples: 60, soc_min: 50, soc_max: 51, p_pv_max: 590 });
    expect(d.e_pv_day_1).toBeCloseTo(4.59);
    expect(d.e_inv_all).toBeCloseTo(1005.9);

    // nothing pending now
    expect(rollup(db, start + 25 * MIN).from).toBeNull();
  });

  it('ignores the day counters in the first minutes after midnight', () => {
    // 00:05 the inverter still shows yesterday's 12.3 kWh; by 10:00 today it reads 2.0
    insert([reading(t0 + 5 * MIN, { e_import_day: 12.3 }), reading(t0 + 10 * HOUR, { e_import_day: 2.0 })]);
    rollup(db, t0 + 11 * HOUR);
    const d = db.prepare('SELECT e_import_day, samples FROM readings_daily WHERE day = ?').get(day) as Record<string, number>;
    expect(d).toEqual({ e_import_day: 2.0, samples: 2 });
  });

  it('extends buckets as more readings arrive', () => {
    const start = t0 + 9 * HOUR;
    insert([reading(start, { p_load: 100 })]);
    rollup(db, start + MIN);
    insert([reading(start + 10_000, { p_load: 300 })]);
    rollup(db, start + 2 * MIN);
    expect(db.prepare('SELECT samples, p_load FROM readings_5min').get()).toEqual({ samples: 2, p_load: 200 });
  });

  it('never replaces a summary with one built from fewer readings', () => {
    const start = t0 + 9 * HOUR;
    insert([reading(start, { p_load: 100 }), reading(start + 10_000, { p_load: 300 })]);
    rollup(db, start + MIN);
    db.prepare('DELETE FROM readings WHERE ts = ?').run(start); // as if pruned
    markDirty(db, start);
    rollup(db, start + 2 * MIN);
    expect(db.prepare('SELECT samples, p_load FROM readings_1h').get()).toEqual({ samples: 2, p_load: 200 });
  });

  it('back-fills summaries for old readings that arrive late', () => {
    const old = t0 - 40 * DAY;
    rollup(db, t0); // initialise on an empty database
    insert([reading(old, { soc: 80 })]);
    const r = rollup(db, t0);
    expect(r.days).toBe(1);
    expect(db.prepare('SELECT day, soc_max FROM readings_daily').get()).toEqual({ day: londonDay(old), soc_max: 80 });
  });

  it('summarises existing readings on first run', () => {
    db.prepare(INSERT_READING_SQL).run(reading(t0 + HOUR)); // inserted without markDirty, as before this feature
    expect(rollup(db, t0 + 2 * HOUR).buckets1h).toBe(1);
  });

  it('spans days and DST changes', () => {
    const d1 = londonMidnight('2026-10-24');
    insert([reading(d1 + 23 * HOUR), reading(londonMidnight('2026-10-25') + 12 * HOUR), reading(londonMidnight('2026-10-26') + HOUR)]);
    rollup(db, londonMidnight('2026-10-26') + 2 * HOUR);
    expect(db.prepare('SELECT day FROM readings_daily ORDER BY day').pluck().all()).toEqual(['2026-10-24', '2026-10-25', '2026-10-26']);
  });
});

describe('prune', () => {
  const now = Date.UTC(2026, 5, 10, 12);
  const retention = { rawDays: 30, fiveMinDays: 730, hourlyDays: 0 };
  const setBacklog = (n: number) =>
    db.prepare("INSERT INTO collector_state (key, value, ts) VALUES ('backlog', ?, 0) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(n));

  beforeEach(() => {
    insert([reading(now - 31 * DAY), reading(now - 29 * DAY), reading(now - 800 * DAY), reading(now - HOUR)]);
  });

  it('waits for pending rollups', () => {
    expect(prune(db, retention, now).skipped).toBe('rollup pending');
    expect(db.prepare('SELECT count(*) FROM readings').pluck().get()).toBe(4);
  });

  it('waits while the collector is catching up', () => {
    rollup(db, now);
    setBacklog(150);
    expect(prune(db, retention, now).skipped).toBe('collector catching up');
  });

  it('deletes each tier past its retention, keeping hourly and daily', () => {
    rollup(db, now);
    setBacklog(0);
    const p = prune(db, retention, now);
    expect(p).toEqual({ raw: 2, fiveMin: 1, hourly: 0 });
    expect(db.prepare('SELECT count(*) FROM readings').pluck().get()).toBe(2);
    expect(db.prepare('SELECT count(*) FROM readings_5min').pluck().get()).toBe(3);
    expect(db.prepare('SELECT count(*) FROM readings_1h').pluck().get()).toBe(4);
    expect(db.prepare('SELECT count(*) FROM readings_daily').pluck().get()).toBe(4);
  });

  it('prunes hourly only when a limit is set', () => {
    rollup(db, now);
    expect(prune(db, { ...retention, hourlyDays: 750 }, now).hourly).toBe(1);
  });
});

describe('retention settings', () => {
  it('defaults', () => expect(retentionFromEnv({})).toEqual({ rawDays: 30, fiveMinDays: 730, hourlyDays: 0 }));
  it('keeps tiers in order and raw ≥ 2 days', () => {
    expect(retentionFromEnv({ RETAIN_RAW_DAYS: '0', RETAIN_5MIN_DAYS: '1', RETAIN_HOURLY_DAYS: '1' })).toEqual({
      rawDays: 2,
      fiveMinDays: 2,
      hourlyDays: 2,
    });
    expect(retentionFromEnv({ RETAIN_RAW_DAYS: 'junk' }).rawDays).toBe(30);
  });
});
