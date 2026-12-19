/** Data for the Today page: a day's power flows from the rollups, and its energy from the inverter's counters. */
import type Database from 'better-sqlite3';
import { londonMidnight, nextLondonDay } from '#lib/london.ts';
import { dayEnergy, type DayEnergy } from './energy.ts';

export interface FlowPoint {
  ts: number;
  // W, all ≥ 0
  pv: number;
  discharge: number;
  import: number;
  load: number;
  charge: number;
  export: number;
  soc: number | null; // %
}

interface Row {
  ts: number;
  p_pv: number | null;
  p_discharge: number | null;
  p_import: number | null;
  p_load: number | null;
  p_charge: number | null;
  p_export: number | null;
  soc: number | null;
}

const COLS = 'ts, p_pv, p_discharge, p_import, p_load, p_charge, p_export, soc';

/** 5-minute buckets for the day, or hourly ones once the day is past 5-minute retention. */
export function flowSeries(db: Database.Database, day: string) {
  const start = londonMidnight(day);
  const end = londonMidnight(nextLondonDay(day));
  let rows = db.prepare(`SELECT ${COLS} FROM readings_5min WHERE ts >= ? AND ts < ? ORDER BY ts`).all(start, end) as Row[];
  let bucketMs = 5 * 60_000;
  if (!rows.length) {
    rows = db.prepare(`SELECT ${COLS} FROM readings_1h WHERE ts >= ? AND ts < ? ORDER BY ts`).all(start, end) as Row[];
    bucketMs = 3_600_000;
  }
  const w = (v: number | null) => Math.max(0, v ?? 0);
  const points: FlowPoint[] = rows.map((r) => ({
    ts: r.ts,
    pv: w(r.p_pv),
    discharge: w(r.p_discharge),
    import: w(r.p_import),
    load: w(r.p_load),
    charge: w(r.p_charge),
    export: w(r.p_export),
    soc: r.soc,
  }));
  return { start, end, bucketMs, points };
}

export interface DaySummary {
  energy: DayEnergy | null;
  socMin: number | null;
  socMax: number | null;
  /** When the counters were read: the latest reading for today, the day's rollup otherwise. */
  source: 'live' | 'daily' | null;
}

const COUNTERS = 'e_pv_day_1, e_pv_day_2, e_inv_day, e_rec_day, e_chg_day, e_dischg_day, e_export_day, e_import_day';

export function daySummary(db: Database.Database, day: string, isToday: boolean): DaySummary {
  const daily = db.prepare(`SELECT soc_min, soc_max, ${COUNTERS} FROM readings_daily WHERE day = ?`).get(day) as
    | (Record<string, number | null> & { soc_min: number | null; soc_max: number | null })
    | undefined;
  let counters: Record<string, number | null> | undefined = daily;
  let source: DaySummary['source'] = daily ? 'daily' : null;
  if (isToday) {
    // The rollup runs every 5 minutes; today's counters are fresher straight from the latest reading.
    const latest = db
      .prepare(`SELECT ${COUNTERS} FROM readings WHERE ts >= ? ORDER BY ts DESC LIMIT 1`)
      .get(londonMidnight(day)) as Record<string, number | null> | undefined;
    if (latest) {
      counters = latest;
      source = 'live';
    }
  }
  return {
    energy: counters ? dayEnergy(counters) : null,
    socMin: daily?.soc_min ?? null,
    socMax: daily?.soc_max ?? null,
    source,
  };
}
