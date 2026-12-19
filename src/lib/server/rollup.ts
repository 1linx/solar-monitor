import type Database from 'better-sqlite3';

/**
 * Rollups and retention for the website database.
 *
 *   readings        raw ~10 s samples        kept RETAIN_RAW_DAYS     (default 30)
 *   readings_5min   5-minute avg/min/max     kept RETAIN_5MIN_DAYS    (default 730)
 *   readings_1h     hourly avg/min/max       kept RETAIN_HOURLY_DAYS  (default 0 = forever)
 *   readings_daily  per London day, inverter energy counters   kept forever
 *
 * Every summary is built from raw readings. Ingest records the oldest newly inserted ts in
 * maintenance_state.dirty_from; rollup() rebuilds the buckets from there to now. Two rules keep
 * summaries from ever being built from partial data:
 *   - prune() deletes nothing while the collector is catching up or a rollup is pending, so a
 *     bucket's raw rows are all present whenever it is rebuilt;
 *   - an existing bucket is only replaced by one built from at least as many samples.
 */

export const BUCKET_AVG = [
  'p_pv_1', 'p_pv_2', 'p_pv', 'p_charge', 'p_discharge', 'p_import', 'p_export',
  'p_inv', 'p_rec', 'p_load', 'soc', 'v_bat', 'v_grid', 't_inner', 't_bat',
] as const;
export const BUCKET_MINMAX = ['soc', 'p_pv', 'p_load', 'p_import', 'p_export'] as const;
export const DAILY_MAX = ['soc', 'p_pv', 'p_load', 'p_import', 'p_export', 't_inner'] as const;
export const DAILY_MIN = ['soc'] as const;
export const DAY_COUNTERS = [
  'e_pv_day_1', 'e_pv_day_2', 'e_inv_day', 'e_rec_day', 'e_chg_day',
  'e_dischg_day', 'e_eps_day', 'e_export_day', 'e_import_day',
] as const;
export const LIFETIME_COUNTERS = [
  'e_pv_all_1', 'e_pv_all_2', 'e_inv_all', 'e_rec_all',
  'e_chg_all', 'e_dischg_all', 'e_export_all', 'e_import_all',
] as const;

/** Columns of readings_5min / readings_1h, in migration order. */
export const BUCKET_COLUMNS = [
  'ts', 'samples', ...BUCKET_AVG,
  ...BUCKET_MINMAX.flatMap((c) => [`${c}_min`, `${c}_max`]),
];
/** Columns of readings_daily, in migration order. */
export const DAILY_COLUMNS = [
  'day', 'ts', 'samples', 'soc_min', 'soc_max',
  ...DAILY_MAX.filter((c) => c !== 'soc').map((c) => `${c}_max`),
  ...DAY_COUNTERS, ...LIFETIME_COUNTERS,
];

/**
 * The inverter resets its day counters at its own midnight, which can lag ours by a few minutes.
 * Ignoring the first minutes of the day keeps yesterday's total out of today's peak.
 */
const DAY_COUNTER_GRACE_MS = 15 * 60_000;

export type Retention = { rawDays: number; fiveMinDays: number; hourlyDays: number };

export function retentionFromEnv(env: Record<string, string | undefined> = process.env): Retention {
  const num = (name: string, def: number) => {
    const v = Number(env[name] ?? def);
    return Number.isFinite(v) && v >= 0 ? v : def;
  };
  // Raw data must outlive at least a couple of days so a whole day can be summarised.
  const rawDays = Math.max(2, num('RETAIN_RAW_DAYS', 30));
  const fiveMinDays = Math.max(rawDays, num('RETAIN_5MIN_DAYS', 730));
  const hourly = num('RETAIN_HOURLY_DAYS', 0);
  const hourlyDays = hourly === 0 ? 0 : Math.max(fiveMinDays, hourly);
  return { rawDays, fiveMinDays, hourlyDays };
}

// ── Europe/London days ──────────────────────────────────────────────────────────────────────────

const londonParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function parts(ms: number) {
  const p: Record<string, string> = Object.fromEntries(londonParts.formatToParts(ms).map((x) => [x.type, x.value]));
  const n = (k: string) => Number(p[k] ?? 0);
  return { y: n('year'), m: n('month'), d: n('day'), h: n('hour'), min: n('minute'), s: n('second') };
}

/** [year, month (1-12), day] of a YYYY-MM-DD string. */
function ymd(day: string): [number, number, number] {
  const [y = 1970, m = 1, d = 1] = day.split('-').map(Number);
  return [y, m, d];
}

/** London's offset from UTC at an instant, in ms (0 in winter, 3,600,000 in summer). */
function offsetAt(ms: number): number {
  const p = parts(ms);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(ms / 1000) * 1000;
}

/** YYYY-MM-DD of the London day containing ms. */
export function londonDay(ms: number): string {
  const p = parts(ms);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** Epoch ms of London midnight for a YYYY-MM-DD day. (UK clocks never change at midnight.) */
export function londonMidnight(day: string): number {
  const [y, m, d] = ymd(day);
  const utcMidnight = Date.UTC(y, m - 1, d);
  return utcMidnight - offsetAt(utcMidnight - offsetAt(utcMidnight));
}

/** The London day after the given one. */
export function nextLondonDay(day: string): string {
  const [y, m, d] = ymd(day);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

// ── State ───────────────────────────────────────────────────────────────────────────────────────

function getState(db: Database.Database, key: string): number | null {
  const row = db.prepare('SELECT value FROM maintenance_state WHERE key = ?').get(key) as { value: number | null } | undefined;
  return row?.value ?? null;
}

function setState(db: Database.Database, key: string, value: number | null) {
  db.prepare(
    'INSERT INTO maintenance_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

/** Called by ingest, in its transaction: remember the oldest newly inserted reading. */
export function markDirty(db: Database.Database, fromTs: number) {
  db.prepare(
    `INSERT INTO maintenance_state (key, value) VALUES ('dirty_from', ?)
     ON CONFLICT(key) DO UPDATE SET value = min(coalesce(value, excluded.value), excluded.value)`,
  ).run(fromTs);
}

// ── Rollup ──────────────────────────────────────────────────────────────────────────────────────

function bucketSql(table: string, sizeMs: number): string {
  const cols = BUCKET_COLUMNS.slice(2);
  const exprs = [
    ...BUCKET_AVG.map((c) => `avg(${c})`),
    ...BUCKET_MINMAX.flatMap((c) => [`min(${c})`, `max(${c})`]),
  ];
  return `
    INSERT INTO ${table} (ts, samples, ${cols.join(', ')})
    SELECT (ts / ${sizeMs}) * ${sizeMs} AS bucket, count(*), ${exprs.join(', ')}
    FROM readings WHERE ts >= ? AND ts < ?
    GROUP BY bucket
    ON CONFLICT(ts) DO UPDATE SET samples = excluded.samples, ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}
    WHERE excluded.samples >= ${table}.samples`;
}

const DAILY_SQL = (() => {
  const cols = DAILY_COLUMNS.slice(3);
  const exprs = [
    'min(soc)', 'max(soc)',
    ...DAILY_MAX.filter((c) => c !== 'soc').map((c) => `max(${c})`),
    ...DAY_COUNTERS.map((c) => `max(CASE WHEN ts >= @graceEnd THEN ${c} END)`),
    ...LIFETIME_COUNTERS.map((c) => `max(${c})`),
  ];
  return `
    INSERT INTO readings_daily (day, ts, samples, ${cols.join(', ')})
    SELECT @day, @start, count(*), ${exprs.join(', ')}
    FROM readings WHERE ts >= @start AND ts < @end
    HAVING count(*) > 0
    ON CONFLICT(day) DO UPDATE SET ts = excluded.ts, samples = excluded.samples, ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}
    WHERE excluded.samples >= readings_daily.samples`;
})();

const FIVE_MIN = 5 * 60_000;
const HOUR = 60 * 60_000;

export type RollupResult = { from: number | null; buckets5: number; buckets1h: number; days: number };

/** Rebuild every summary touched by readings inserted since the last rollup. */
export function rollup(db: Database.Database, now = Date.now()): RollupResult {
  return db.transaction((): RollupResult => {
    let dirty = getState(db, 'dirty_from');
    // First run on a database that already holds readings: summarise all of them.
    if (getState(db, 'initialised') === null) {
      const oldest = db.prepare('SELECT min(ts) FROM readings').pluck().get() as number | null;
      if (oldest !== null) dirty = Math.min(dirty ?? oldest, oldest);
      setState(db, 'initialised', now);
    }
    if (dirty === null) return { from: null, buckets5: 0, buckets1h: 0, days: 0 };

    const end = Math.max(now, (db.prepare('SELECT max(ts) FROM readings').pluck().get() as number | null) ?? now) + 1;
    const from5 = Math.floor(dirty / FIVE_MIN) * FIVE_MIN;
    const from1h = Math.floor(dirty / HOUR) * HOUR;
    const buckets5 = db.prepare(bucketSql('readings_5min', FIVE_MIN)).run(from5, end).changes;
    const buckets1h = db.prepare(bucketSql('readings_1h', HOUR)).run(from1h, end).changes;

    const daily = db.prepare(DAILY_SQL);
    let days = 0;
    for (let day = londonDay(dirty); londonMidnight(day) < end; day = nextLondonDay(day)) {
      const start = londonMidnight(day);
      const dayEnd = londonMidnight(nextLondonDay(day));
      days += daily.run({ day, start, end: dayEnd, graceEnd: start + DAY_COUNTER_GRACE_MS }).changes;
    }

    setState(db, 'dirty_from', null);
    setState(db, 'last_rollup', now);
    return { from: dirty, buckets5, buckets1h, days };
  })();
}

// ── Retention ───────────────────────────────────────────────────────────────────────────────────

export type PruneResult = { skipped?: string; raw: number; fiveMin: number; hourly: number };

/**
 * Delete data past its retention. Does nothing while the collector reports a backlog or a rollup
 * is pending, so raw rows are never deleted before they've been summarised.
 */
export function prune(db: Database.Database, retention: Retention, now = Date.now()): PruneResult {
  const none = { raw: 0, fiveMin: 0, hourly: 0 };
  if (getState(db, 'dirty_from') !== null) return { skipped: 'rollup pending', ...none };
  const backlog = db.prepare("SELECT value FROM collector_state WHERE key = 'backlog'").pluck().get() as string | undefined;
  if (backlog !== undefined && Number(backlog) > 0) return { skipped: 'collector catching up', ...none };

  const day = 86_400_000;
  return db.transaction(() => ({
    raw: db.prepare('DELETE FROM readings WHERE ts < ?').run(now - retention.rawDays * day).changes,
    fiveMin: db.prepare('DELETE FROM readings_5min WHERE ts < ?').run(now - retention.fiveMinDays * day).changes,
    hourly: retention.hourlyDays
      ? db.prepare('DELETE FROM readings_1h WHERE ts < ?').run(now - retention.hourlyDays * day).changes
      : 0,
  }))();
}
