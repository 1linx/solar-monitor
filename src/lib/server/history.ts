/**
 * Energy totals for any period, for the History page.
 *
 * Power readings are integrated over the period, from the finest data still kept for each part of it:
 * raw ~10 s readings (30 days by default), then 5-minute averages (2 years), then hourly averages.
 * The inverter's own counters only count in 0.1 kWh steps and reset at midnight, so they can't give an
 * hour's figures; for whole days they're shown alongside as a cross-check.
 *
 * Home use is split by where it came from, sample by sample: solar first, then battery, then grid.
 * The same goes for where solar went (home, battery, grid) and where battery charge came from.
 */
import type Database from 'better-sqlite3';
import { londonDay, londonHHMM, londonMidnight, londonTime, nextLondonDay } from '#lib/london.ts';
import { dayEnergy } from './energy.ts';
import { eventTitle } from './octoplus-auto.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** A gap between raw readings longer than this is counted as missing data, not bridged. */
const MAX_RAW_GAP = 60_000;

export interface Flows {
  pv: number;
  pv1: number;
  pv2: number;
  load: number;
  import: number;
  export: number;
  charge: number;
  discharge: number;
  solarToHome: number;
  batteryToHome: number;
  gridToHome: number;
  solarToBattery: number;
  gridToBattery: number;
  solarToGrid: number;
  batteryToGrid: number;
}

const zero = (): Flows => ({
  pv: 0, pv1: 0, pv2: 0, load: 0, import: 0, export: 0, charge: 0, discharge: 0,
  solarToHome: 0, batteryToHome: 0, gridToHome: 0, solarToBattery: 0, gridToBattery: 0, solarToGrid: 0, batteryToGrid: 0,
});

interface Sample {
  p_pv_1: number | null;
  p_pv_2: number | null;
  p_pv: number | null;
  p_load: number | null;
  p_import: number | null;
  p_export: number | null;
  p_charge: number | null;
  p_discharge: number | null;
}

/** Add `ms` of a sample's power (W) to the totals, in Wh. */
function add(f: Flows, s: Sample, ms: number) {
  const w = (v: number | null) => Math.max(0, v ?? 0);
  const pv = w(s.p_pv), load = w(s.p_load), imp = w(s.p_import), exp = w(s.p_export);
  const chg = w(s.p_charge), dis = w(s.p_discharge);
  const solarToHome = Math.min(pv, load);
  const batteryToHome = Math.min(dis, load - solarToHome);
  const gridToHome = Math.max(0, load - solarToHome - batteryToHome);
  const solarToBattery = Math.min(chg, Math.max(0, pv - solarToHome));
  const gridToBattery = Math.max(0, chg - solarToBattery);
  const solarToGrid = Math.min(exp, Math.max(0, pv - solarToHome - solarToBattery));
  const batteryToGrid = Math.max(0, exp - solarToGrid);
  const h = ms / HOUR;
  f.pv += pv * h;
  f.pv1 += w(s.p_pv_1) * h;
  f.pv2 += w(s.p_pv_2) * h;
  f.load += load * h;
  f.import += imp * h;
  f.export += exp * h;
  f.charge += chg * h;
  f.discharge += dis * h;
  f.solarToHome += solarToHome * h;
  f.batteryToHome += batteryToHome * h;
  f.gridToHome += gridToHome * h;
  f.solarToBattery += solarToBattery * h;
  f.gridToBattery += gridToBattery * h;
  f.solarToGrid += solarToGrid * h;
  f.batteryToGrid += batteryToGrid * h;
}

type Resolution = 'raw' | '5min' | '1h';

interface Acc {
  flows: Flows; // Wh while accumulating
  coveredMs: number;
  socFirst: { ts: number; v: number } | null;
  socLast: { ts: number; v: number } | null;
  socMin: number | null;
  socMax: number | null;
  peakLoad: number | null;
  used: Set<Resolution>;
}

function noteSoc(a: Acc, ts: number, v: number | null, lo: number | null, hi: number | null) {
  if (v == null) return;
  if (!a.socFirst || ts < a.socFirst.ts) a.socFirst = { ts, v };
  if (!a.socLast || ts > a.socLast.ts) a.socLast = { ts, v };
  const mn = lo ?? v, mx = hi ?? v;
  a.socMin = a.socMin == null ? mn : Math.min(a.socMin, mn);
  a.socMax = a.socMax == null ? mx : Math.max(a.socMax, mx);
}

const peak = (a: Acc, v: number | null) => {
  if (v != null) a.peakLoad = a.peakLoad == null ? v : Math.max(a.peakLoad, v);
};

const SAMPLE_COLS = 'p_pv_1, p_pv_2, p_pv, p_load, p_import, p_export, p_charge, p_discharge';

/**
 * Raw readings: each one stands until the next. Before a gap longer than MAX_RAW_GAP (or at the end), it
 * stands for the usual interval between readings instead, so missing data isn't filled in.
 */
function addRaw(db: Database.Database, a: Acc, from: number, to: number) {
  const rows = db
    .prepare(`SELECT ts, ${SAMPLE_COLS}, soc FROM readings WHERE ts >= ? AND ts < ? ORDER BY ts`)
    .all(from - MAX_RAW_GAP, to) as (Sample & { ts: number; soc: number | null })[];
  const gaps = rows.slice(1).map((r, i) => r.ts - rows[i]!.ts).filter((g) => g > 0 && g <= MAX_RAW_GAP).sort((x, y) => x - y);
  const usual = gaps.length ? gaps[Math.floor(gaps.length / 2)]! : 10_000;
  let used = false;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const next = rows[i + 1]?.ts;
    const stands = next != null && next - r.ts <= MAX_RAW_GAP ? next - r.ts : usual;
    const start = Math.max(r.ts, from);
    const end = Math.min(r.ts + stands, to);
    if (end <= start) continue;
    used = true;
    add(a.flows, r, end - start);
    a.coveredMs += end - start;
    if (r.ts >= from) {
      noteSoc(a, r.ts, r.soc, null, null);
      peak(a, r.p_load);
    }
  }
  if (used) a.used.add('raw');
}

/** Rollup buckets: each bucket's average power over the part of it inside [from, to). */
function addBuckets(db: Database.Database, a: Acc, table: 'readings_5min' | 'readings_1h', bucketMs: number, from: number, to: number) {
  const rows = db
    .prepare(`SELECT ts, ${SAMPLE_COLS}, soc, soc_min, soc_max, p_load_max FROM ${table} WHERE ts > ? AND ts < ? AND samples > 0 ORDER BY ts`)
    .all(from - bucketMs, to) as (Sample & { ts: number; soc: number | null; soc_min: number | null; soc_max: number | null; p_load_max: number | null })[];
  for (const r of rows) {
    const start = Math.max(r.ts, from);
    const end = Math.min(r.ts + bucketMs, to);
    if (end <= start) continue;
    add(a.flows, r, end - start);
    a.coveredMs += end - start;
    // Min/max cover the whole bucket, so only use them for buckets wholly inside the period.
    const whole = start === r.ts && end === r.ts + bucketMs;
    noteSoc(a, r.ts, r.soc, whole ? r.soc_min : null, whole ? r.soc_max : null);
    peak(a, whole ? r.p_load_max : r.p_load);
  }
  if (rows.length) a.used.add(table === 'readings_5min' ? '5min' : '1h');
}

const ceilHour = (ms: number) => Math.ceil(ms / HOUR) * HOUR;

/** Integrate [from, to): hourly before the 5-minute data starts, 5-minute before the raw data starts, raw after. */
function accumulate(db: Database.Database, from: number, to: number): Acc {
  const a: Acc = { flows: zero(), coveredMs: 0, socFirst: null, socLast: null, socMin: null, socMax: null, peakLoad: null, used: new Set() };
  if (to <= from) return a;
  const oldest = (t: string) => (db.prepare(`SELECT min(ts) AS ts FROM ${t}`).get() as { ts: number | null }).ts;
  const rawStart = ceilHour(oldest('readings') ?? Infinity);
  const fiveStart = Math.min(rawStart, ceilHour(oldest('readings_5min') ?? Infinity));
  const parts: [number, number][] = [
    [from, Math.min(to, fiveStart)],
    [Math.max(from, fiveStart), Math.min(to, rawStart)],
    [Math.max(from, rawStart), to],
  ];
  if (parts[0]![1] > parts[0]![0]) addBuckets(db, a, 'readings_1h', HOUR, parts[0]![0], parts[0]![1]);
  if (parts[1]![1] > parts[1]![0]) addBuckets(db, a, 'readings_5min', 5 * MIN, parts[1]![0], parts[1]![1]);
  if (parts[2]![1] > parts[2]![0]) addRaw(db, a, parts[2]![0], parts[2]![1]);
  return a;
}

const kwh = (f: Flows): Flows => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v / 1000])) as unknown as Flows;

export interface Meter {
  importKwh: number | null;
  importPence: number | null;
  exportKwh: number | null;
  exportPence: number | null;
  /** Half-hours in the period, and how many Octopus has sent so far (import). */
  slots: number;
  received: number;
}

/** The smart meter's half-hours from Octopus, for periods on half-hour boundaries. Null if not aligned. */
function meter(db: Database.Database, from: number, to: number): Meter | null {
  const HALF = 30 * MIN;
  if (from % HALF !== 0 || to % HALF !== 0) return null;
  const q = db.prepare(
    "SELECT count(*) AS n, sum(kwh) AS kwh, sum(pence) AS pence, count(pence) AS priced FROM octopus_halfhours WHERE direction = ? AND ts >= ? AND ts < ?",
  );
  const imp = q.get('import', from, to) as { n: number; kwh: number | null; pence: number | null; priced: number };
  const exp = q.get('export', from, to) as { n: number; kwh: number | null; pence: number | null; priced: number };
  if (!imp.n && !exp.n) return { importKwh: null, importPence: null, exportKwh: null, exportPence: null, slots: (to - from) / HALF, received: 0 };
  return {
    importKwh: imp.n ? imp.kwh : null,
    importPence: imp.priced ? imp.pence : null,
    exportKwh: exp.n ? exp.kwh : null,
    exportPence: exp.priced ? exp.pence : null,
    slots: (to - from) / HALF,
    received: imp.n,
  };
}

export interface Counters {
  days: number;
  pvKwh: number;
  loadKwh: number;
  importKwh: number;
  exportKwh: number;
  chargeKwh: number;
  dischargeKwh: number;
}

/** The inverter's own daily counters, summed, when the period is whole London days that are all rolled up. */
function counters(db: Database.Database, from: number, to: number): Counters | null {
  const startDay = londonDay(from);
  if (londonMidnight(startDay) !== from || londonMidnight(londonDay(to)) !== to) return null;
  const days: string[] = [];
  for (let d = startDay; londonMidnight(d) < to; d = nextLondonDay(d)) days.push(d);
  if (!days.length || days.length > 400) return null;
  const rows = db
    .prepare(`SELECT * FROM readings_daily WHERE day >= ? AND day <= ?`)
    .all(days[0], days[days.length - 1]) as Record<string, number | null>[];
  if (rows.length !== days.length) return null;
  const c: Counters = { days: days.length, pvKwh: 0, loadKwh: 0, importKwh: 0, exportKwh: 0, chargeKwh: 0, dischargeKwh: 0 };
  for (const r of rows) {
    const e = dayEnergy(r);
    c.pvKwh += e.pvKwh;
    c.loadKwh += e.loadKwh;
    c.importKwh += e.importKwh;
    c.exportKwh += e.exportKwh;
    c.chargeKwh += e.chargeKwh;
    c.dischargeKwh += e.dischargeKwh;
  }
  return c;
}

export interface Usual {
  days: number;
  kind: 'weekdays' | 'weekend days';
  loadKwh: number;
  importKwh: number;
}

const isWeekend = (ms: number) => {
  const wd = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short' }).format(ms);
  return wd === 'Sat' || wd === 'Sun';
};

/**
 * What the house usually uses at this time: the same clock times on up to the previous 10 weekdays
 * (or weekend days), skipping days with less than 90% data. A rough guide to the kind of baseline Octopus
 * judges Saving Sessions against; theirs uses the meter and its own rules.
 */
function usual(db: Database.Database, from: number, to: number): Usual | null {
  if (to - from > DAY) return null;
  const weekend = isWeekend(from);
  const fromTime = londonHHMM(from);
  const spanMs = to - from;
  let day = londonDay(from);
  let n = 0, load = 0, imp = 0;
  for (let tries = 0; tries < 30 && n < 10; tries++) {
    day = londonDay(londonMidnight(day) - 12 * HOUR);
    const start = londonTime(day, fromTime);
    if (isWeekend(start) !== weekend) continue;
    const a = accumulate(db, start, start + spanMs);
    if (a.coveredMs < spanMs * 0.9) continue;
    n++;
    load += a.flows.load / 1000;
    imp += a.flows.import / 1000;
  }
  if (n < 3) return null;
  return { days: n, kind: weekend ? 'weekend days' : 'weekdays', loadKwh: load / n, importKwh: imp / n };
}

export interface PeriodReport {
  from: number;
  to: number;
  /** `to` clipped to now: the part that has happened. */
  until: number;
  flows: Flows; // kWh
  coverage: number; // 0–1 of [from, until)
  resolution: Resolution[];
  soc: { start: number | null; end: number | null; min: number | null; max: number | null };
  peakLoadW: number | null;
  avgLoadW: number | null;
  selfSufficiency: number | null;
  meter: Meter | null;
  counters: Counters | null;
  usual: Usual | null;
}

export function periodReport(db: Database.Database, from: number, to: number, now = Date.now()): PeriodReport {
  const until = Math.min(to, now);
  const a = accumulate(db, from, until);
  const f = kwh(a.flows);
  const spanMs = until - from;
  return {
    from,
    to,
    until,
    flows: f,
    coverage: spanMs > 0 ? Math.min(1, a.coveredMs / spanMs) : 0,
    resolution: (['raw', '5min', '1h'] as const).filter((r) => a.used.has(r)),
    soc: { start: a.socFirst?.v ?? null, end: a.socLast?.v ?? null, min: a.socMin, max: a.socMax },
    peakLoadW: a.peakLoad,
    avgLoadW: a.coveredMs > 0 ? (a.flows.load / a.coveredMs) * HOUR : null,
    selfSufficiency: f.load > 0 ? Math.max(0, Math.min(1, 1 - f.gridToHome / f.load)) : null,
    meter: until === to ? meter(db, from, to) : null,
    counters: until === to ? counters(db, from, to) : null,
    usual: until === to ? usual(db, from, to) : null,
  };
}

// ---- choosing the period ----

export interface PastEvent {
  code: string;
  title: string;
  from: number;
  to: number;
}

/** Octoplus events you took part in that have started, newest first. */
export function pastEvents(db: Database.Database, now = Date.now(), limit = 20): PastEvent[] {
  const rows = db
    .prepare(
      'SELECT code, campaign, name, start_at, end_at FROM octopus_events WHERE participant = 1 AND gone_at IS NULL AND start_at <= ? ORDER BY start_at DESC LIMIT ?',
    )
    .all(now, limit) as { code: string; campaign: string; name: string; start_at: number; end_at: number }[];
  return rows.map((r) => ({
    code: r.code,
    title: eventTitle({ campaign: r.campaign, name: r.name, startAt: r.start_at, endAt: r.end_at }),
    from: r.start_at,
    to: r.end_at,
  }));
}

export const PRESETS = {
  today: 'Today',
  yesterday: 'Yesterday',
  week: 'Last 7 days',
  month: 'This month',
  'last-month': 'Last month',
  year: 'This year',
} as const;
export type Preset = keyof typeof PRESETS;

export function presetRange(p: Preset, now = Date.now()): { from: number; to: number } {
  const today = londonDay(now);
  const midnight = londonMidnight(today);
  const firstOfMonth = (d: string) => `${d.slice(0, 7)}-01`;
  switch (p) {
    case 'today':
      return { from: midnight, to: londonMidnight(nextLondonDay(today)) };
    case 'yesterday':
      return { from: londonMidnight(londonDay(midnight - 12 * HOUR)), to: midnight };
    case 'week': {
      let d = today;
      for (let i = 0; i < 6; i++) d = londonDay(londonMidnight(d) - 12 * HOUR);
      return { from: londonMidnight(d), to: londonMidnight(nextLondonDay(today)) };
    }
    case 'month':
      return { from: londonMidnight(firstOfMonth(today)), to: londonMidnight(nextLondonDay(today)) };
    case 'last-month': {
      const thisFirst = londonMidnight(firstOfMonth(today));
      return { from: londonMidnight(firstOfMonth(londonDay(thisFirst - 12 * HOUR))), to: thisFirst };
    }
    case 'year':
      return { from: londonMidnight(`${today.slice(0, 4)}-01-01`), to: londonMidnight(nextLondonDay(today)) };
  }
}

/** "YYYY-MM-DDTHH:MM" (London wall clock, as a datetime-local input sends it) → epoch ms, or NaN. */
export function parseLocal(v: string | null): number {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(v ?? '');
  if (!m) return NaN;
  const [h, mi] = m[2]!.split(':').map(Number);
  if (h! > 23 || mi! > 59) return NaN;
  const ms = londonTime(m[1]!, m[2]!);
  // Reject dates that roll over (e.g. 31 Feb) by checking they read back the same.
  return londonDay(ms) === m[1] && londonHHMM(ms) === m[2] ? ms : NaN;
}

export const toLocal = (ms: number) => `${londonDay(ms)}T${londonHHMM(ms)}`;

export const EARLIEST = Date.UTC(2020, 0, 1);
