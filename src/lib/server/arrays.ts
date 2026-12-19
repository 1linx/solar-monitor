/**
 * Data for the Arrays page: the two PV inputs compared per kWp, so the 12-panel and 4-panel arrays read
 * like-for-like. PV1/PV2 → array A/B comes from PV1_ARRAY / PV2_ARRAY (config.ts).
 */
import type Database from 'better-sqlite3';
import { londonDay, londonMidnight, nextLondonDay } from '#lib/london.ts';
import { arrayInfo, serverConfig } from './config.ts';

export type ArrayKey = 'A' | 'B';

export interface ArrayMeta {
  key: ArrayKey;
  input: 1 | 2; // PV input on the inverter
  kwp: number;
  label: string;
}

export interface DayPoint {
  ts: number;
  a: number | null; // W/kWp
  b: number | null;
}

export interface ArrayDayStats {
  key: ArrayKey;
  kwh: number | null;
  kwhPerKwp: number | null;
  peakWPerKwp: number | null;
  peakAt: number | null;
  share: number | null; // fraction of the day's PV
  source: 'counter' | 'integrated' | null;
}

export interface YieldDay {
  day: string;
  ts: number; // London midnight
  a: number | null; // kWh/kWp
  b: number | null;
}

export interface MappingCheck {
  /** Lifetime kWh from the inverter's counters, per input. */
  lifetime: { pv1: number; pv2: number } | null;
  /** Ratio of kWh/kWp between the arrays (≥ 1) under the current mapping and with PV1/PV2 swapped. */
  ratioAsConfigured: number | null;
  ratioIfSwapped: number | null;
  /** Production-weighted centre of the day (minutes after London midnight) per input, last 14 days. */
  centre: { pv1: number | null; pv2: number | null };
  looksSwapped: boolean;
}

const BUCKET_MS = 5 * 60_000;

export function arrayMeta(): { pv1: ArrayMeta; pv2: ArrayMeta; byKey: Record<ArrayKey, ArrayMeta> } {
  const k1 = (serverConfig.pv1Array === 'B' ? 'B' : 'A') as ArrayKey;
  const k2 = (k1 === 'A' ? 'B' : 'A') as ArrayKey;
  const pv1: ArrayMeta = { key: k1, input: 1, ...arrayInfo(k1) };
  const pv2: ArrayMeta = { key: k2, input: 2, ...arrayInfo(k2) };
  return { pv1, pv2, byKey: { [k1]: pv1, [k2]: pv2 } as Record<ArrayKey, ArrayMeta> };
}

interface BucketRow {
  ts: number;
  p_pv_1: number | null;
  p_pv_2: number | null;
}

/** Day series in W/kWp: 5-minute buckets, or hourly ones once the day is past 5-minute retention. */
export function daySeries(db: Database.Database, day: string) {
  const start = londonMidnight(day);
  const end = londonMidnight(nextLondonDay(day));
  const { pv1, pv2 } = arrayMeta();
  let rows = db
    .prepare('SELECT ts, p_pv_1, p_pv_2 FROM readings_5min WHERE ts >= ? AND ts < ? ORDER BY ts')
    .all(start, end) as BucketRow[];
  let bucketMs = BUCKET_MS;
  if (!rows.length) {
    rows = db.prepare('SELECT ts, p_pv_1, p_pv_2 FROM readings_1h WHERE ts >= ? AND ts < ? ORDER BY ts').all(start, end) as BucketRow[];
    bucketMs = 3_600_000;
  }
  const perKwp = (w: number | null, kwp: number) => (w == null || !kwp ? null : Math.max(0, w) / kwp);
  const points: DayPoint[] = rows.map((r) => {
    const v1 = perKwp(r.p_pv_1, pv1.kwp);
    const v2 = perKwp(r.p_pv_2, pv2.kwp);
    return { ts: r.ts, a: pv1.key === 'A' ? v1 : v2, b: pv1.key === 'A' ? v2 : v1 };
  });
  return { start, end, bucketMs, points };
}

/** Per-array totals for a day: the inverter's day counters when the rollup has them, else integrated power. */
export function dayStats(db: Database.Database, day: string, points: DayPoint[], bucketMs: number): Record<ArrayKey, ArrayDayStats> {
  const { pv1, byKey } = arrayMeta();
  const row = db.prepare('SELECT e_pv_day_1, e_pv_day_2 FROM readings_daily WHERE day = ?').get(day) as
    | { e_pv_day_1: number | null; e_pv_day_2: number | null }
    | undefined;
  const counter: Record<ArrayKey, number | null> = { A: null, B: null };
  if (row) {
    counter[pv1.key] = row.e_pv_day_1;
    counter[pv1.key === 'A' ? 'B' : 'A'] = row.e_pv_day_2;
  }
  const out = {} as Record<ArrayKey, ArrayDayStats>;
  for (const key of ['A', 'B'] as const) {
    const kwp = byKey[key].kwp;
    let peak: number | null = null;
    let peakAt: number | null = null;
    let integ = 0;
    let any = false;
    for (const p of points) {
      const v = key === 'A' ? p.a : p.b;
      if (v == null) continue;
      any = true;
      integ += (v * kwp * bucketMs) / 3_600_000 / 1000; // kWh
      if (peak == null || v > peak) {
        peak = v;
        peakAt = p.ts;
      }
    }
    const fromCounter = counter[key];
    const kwh = fromCounter != null ? fromCounter : any ? integ : null;
    out[key] = {
      key,
      kwh,
      kwhPerKwp: kwh != null && kwp ? kwh / kwp : null,
      peakWPerKwp: peak,
      peakAt: peak && peak > 0 ? peakAt : null,
      share: null,
      source: fromCounter != null ? 'counter' : any ? 'integrated' : null,
    };
  }
  const total = (out.A.kwh ?? 0) + (out.B.kwh ?? 0);
  if (total > 0) {
    out.A.share = (out.A.kwh ?? 0) / total;
    out.B.share = (out.B.kwh ?? 0) / total;
  }
  return out;
}

/** Daily yield per kWp for the last `days` days up to and including `today`. */
export function dailyYields(db: Database.Database, today: string, days: number): YieldDay[] {
  let first = today;
  for (let i = 1; i < days; i++) first = londonDay(londonMidnight(first) - 12 * 3_600_000);
  const { pv1, pv2 } = arrayMeta();
  const rows = db
    .prepare('SELECT day, ts, e_pv_day_1, e_pv_day_2 FROM readings_daily WHERE day >= ? AND day <= ? ORDER BY day')
    .all(first, today) as { day: string; ts: number; e_pv_day_1: number | null; e_pv_day_2: number | null }[];
  return rows.map((r) => {
    const y1 = r.e_pv_day_1 == null ? null : r.e_pv_day_1 / pv1.kwp;
    const y2 = r.e_pv_day_2 == null ? null : r.e_pv_day_2 / pv2.kwp;
    return { day: r.day, ts: r.ts, a: pv1.key === 'A' ? y1 : y2, b: pv1.key === 'A' ? y2 : y1 };
  });
}

/** Minutes after London midnight. */
function minuteOfDay(ts: number): number {
  return (ts - londonMidnight(londonDay(ts))) / 60_000;
}

/**
 * Is PV1/PV2 wired the way the config says? Two pieces of evidence:
 *  - lifetime energy: per kWp, two arrays at the same tilt in the same place should land within ~2× of
 *    each other. If the configured mapping puts them far apart and the swap brings them close, it's swapped.
 *  - timing: the input whose output centres earlier in the day faces further east (shown, not judged,
 *    because the orientation convention of the panel survey is unknown).
 */
export function mappingCheck(db: Database.Database, now: number): MappingCheck {
  const { pv1, pv2 } = arrayMeta();
  const life = db
    .prepare('SELECT e_pv_all_1, e_pv_all_2 FROM readings WHERE e_pv_all_1 IS NOT NULL AND e_pv_all_2 IS NOT NULL ORDER BY ts DESC LIMIT 1')
    .get() as { e_pv_all_1: number; e_pv_all_2: number } | undefined;

  let ratioAsConfigured: number | null = null;
  let ratioIfSwapped: number | null = null;
  let looksSwapped = false;
  if (life && life.e_pv_all_1 > 0 && life.e_pv_all_2 > 0 && pv1.kwp && pv2.kwp) {
    const r = (x: number) => (x >= 1 ? x : 1 / x);
    ratioAsConfigured = r(life.e_pv_all_1 / pv1.kwp / (life.e_pv_all_2 / pv2.kwp));
    ratioIfSwapped = r(life.e_pv_all_1 / pv2.kwp / (life.e_pv_all_2 / pv1.kwp));
    // Only flag it when the evidence is lopsided: configured implausible, swapped plausible.
    looksSwapped = ratioAsConfigured > 2.5 && ratioIfSwapped < 2 && ratioIfSwapped * 2 < ratioAsConfigured;
  }

  const since = now - 14 * 86_400_000;
  const rows = db.prepare('SELECT ts, p_pv_1, p_pv_2 FROM readings_5min WHERE ts >= ? AND (p_pv_1 > 0 OR p_pv_2 > 0)').all(since) as BucketRow[];
  const acc = { w1: 0, m1: 0, w2: 0, m2: 0 };
  for (const r of rows) {
    const mid = minuteOfDay(r.ts + BUCKET_MS / 2);
    const p1 = Math.max(0, r.p_pv_1 ?? 0);
    const p2 = Math.max(0, r.p_pv_2 ?? 0);
    acc.w1 += p1;
    acc.m1 += p1 * mid;
    acc.w2 += p2;
    acc.m2 += p2 * mid;
  }
  // Need a meaningful amount of energy before a centre time means anything (~0.5 kWh per input).
  const enough = (w: number) => (w * BUCKET_MS) / 3_600_000 >= 500;
  return {
    lifetime: life ? { pv1: life.e_pv_all_1, pv2: life.e_pv_all_2 } : null,
    ratioAsConfigured,
    ratioIfSwapped,
    centre: { pv1: enough(acc.w1) ? acc.m1 / acc.w1 : null, pv2: enough(acc.w2) ? acc.m2 / acc.w2 : null },
    looksSwapped,
  };
}
