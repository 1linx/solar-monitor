/** Numbers for the Octopus page, from the synced tables (octopus.ts). */
import type Database from 'better-sqlite3';
import { londonDay, londonHHMM, londonMidnight, nextLondonDay } from '#lib/london.ts';
import { validLength } from '#lib/schedule.ts';
import { eventKind } from './octoplus-auto.ts';
import { getState, rateAt, type OctopusAccount, type TariffInfo } from './octopus.ts';

export interface Money {
  importKwh: number;
  importPence: number; // energy only
  standingPence: number;
  exportKwh: number;
  exportPence: number;
  /** What the period cost: import + standing − export. */
  netPence: number;
  days: number;
}

export interface DayMoney extends Money {
  day: string;
  ts: number; // London midnight
}

export interface OctopusEvent {
  code: string;
  campaign: string;
  name: string;
  startAt: number;
  endAt: number;
  participant: boolean;
  /** Status of the matching Schedule entry, if one exists. */
  scheduled: string | null;
  /** Can be added to the Schedule as-is (length the planner supports, not started, not already in). */
  addable: boolean;
  /** What the automatic scheduling did with it, when it first appeared. */
  auto: { result: string; message: string | null } | null;
  /** Cancelled in the Octopus app (a booking that's no longer listed). */
  gone: boolean;
}

const zero = (): Money => ({ importKwh: 0, importPence: 0, standingPence: 0, exportKwh: 0, exportPence: 0, netPence: 0, days: 0 });

function add(into: Money, m: Money) {
  into.importKwh += m.importKwh;
  into.importPence += m.importPence;
  into.standingPence += m.standingPence;
  into.exportKwh += m.exportKwh;
  into.exportPence += m.exportPence;
  into.netPence += m.netPence;
  into.days += m.days;
}

/** Per London day, from the half-hours. A day counts once it has import data. */
export function dailyMoney(db: Database.Database, acct: OctopusAccount, fromTs: number): DayMoney[] {
  const rows = db.prepare('SELECT direction, ts, kwh, pence FROM octopus_halfhours WHERE ts >= ? ORDER BY ts').all(fromTs) as {
    direction: 'import' | 'export';
    ts: number;
    kwh: number;
    pence: number | null;
  }[];
  const byDay = new Map<string, DayMoney & { slots: number }>();
  for (const r of rows) {
    const day = londonDay(r.ts);
    let d = byDay.get(day);
    if (!d) {
      d = { ...zero(), day, ts: londonMidnight(day), slots: 0 };
      byDay.set(day, d);
    }
    if (r.direction === 'import') {
      d.importKwh += r.kwh;
      d.importPence += r.pence ?? 0;
      d.slots++;
    } else {
      d.exportKwh += r.kwh;
      d.exportPence += r.pence ?? 0;
    }
  }
  const out: DayMoney[] = [];
  for (const d of byDay.values()) {
    if (!d.slots) continue;
    d.standingPence = rateAt(db, acct, 'import', 'standing', d.ts + 12 * 3_600_000) ?? 0;
    d.netPence = d.importPence + d.standingPence - d.exportPence;
    d.days = 1;
    const { slots: _slots, ...m } = d;
    out.push(m);
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** The last day with a full set of import half-hours (the meter runs a day or so behind). */
export function latestFullDay(db: Database.Database): string | null {
  const last = db.prepare("SELECT max(ts) FROM octopus_halfhours WHERE direction = 'import'").pluck().get() as number | null;
  if (last == null) return null;
  const day = londonDay(last);
  const end = londonMidnight(nextLondonDay(day));
  return last + 30 * 60_000 >= end ? day : londonDay(londonMidnight(day) - 12 * 3_600_000);
}

function sum(days: DayMoney[], from: string, to: string): Money {
  const m = zero();
  for (const d of days) if (d.day >= from && d.day <= to) add(m, d);
  return m;
}

const minusDays = (day: string, n: number) => {
  let d = day;
  for (let i = 0; i < n; i++) d = londonDay(londonMidnight(d) - 12 * 3_600_000);
  return d;
};

export function octopusView(db: Database.Database, now = Date.now()) {
  const acct = getState<OctopusAccount>(db, 'account')?.value ?? null;
  const sync = getState<{ ok: boolean; error: string | null; at: number }>(db, 'sync')?.value ?? null;
  const tariffs = getState<TariffInfo[]>(db, 'tariffs')?.value ?? [];
  const balance = getState<{ pence: number }>(db, 'balance') ?? null;
  const octoplus = getState<{ status: string | null; campaigns: string[] }>(db, 'octoplus')?.value ?? null;

  const latest = latestFullDay(db);
  let periods: { key: string; label: string; from: string; to: string; money: Money }[] = [];
  let daily: DayMoney[] = [];
  let monthly: { month: string; ts: number; money: Money }[] = [];
  let meterVsInverter: { day: string; meterImport: number; meterExport: number; inverterImport: number | null; inverterExport: number | null } | null = null;

  if (acct && latest) {
    const yearAgo = minusDays(latest, 400);
    const all = dailyMoney(db, acct, londonMidnight(yearAgo));
    const monthStart = `${latest.slice(0, 8)}01`;
    periods = [
      { key: 'day', label: 'Latest day', from: latest, to: latest, money: sum(all, latest, latest) },
      { key: 'week', label: 'Last 7 days', from: minusDays(latest, 6), to: latest, money: sum(all, minusDays(latest, 6), latest) },
      { key: 'month', label: 'This month', from: monthStart, to: latest, money: sum(all, monthStart, latest) },
      { key: '30', label: 'Last 30 days', from: minusDays(latest, 29), to: latest, money: sum(all, minusDays(latest, 29), latest) },
      { key: 'year', label: 'Last 12 months', from: minusDays(latest, 364), to: latest, money: sum(all, minusDays(latest, 364), latest) },
    ];
    daily = all.filter((d) => d.day >= minusDays(latest, 29));
    const months = new Map<string, { month: string; ts: number; money: Money }>();
    for (const d of all) {
      const key = d.day.slice(0, 7);
      const m = months.get(key) ?? { month: key, ts: londonMidnight(`${key}-01`), money: zero() };
      add(m.money, d);
      months.set(key, m);
    }
    monthly = [...months.values()].sort((a, b) => b.ts - a.ts).slice(0, 13);

    // Latest day with both meter and inverter figures (the meter runs a day or more behind).
    const inv = db.prepare('SELECT e_import_day, e_export_day FROM readings_daily WHERE day = ? AND e_import_day IS NOT NULL');
    for (let i = all.length - 1; i >= 0 && i >= all.length - 14; i--) {
      const d = all[i]!;
      const r = inv.get(d.day) as { e_import_day: number; e_export_day: number | null } | undefined;
      if (!r) continue;
      meterVsInverter = { day: d.day, meterImport: d.importKwh, meterExport: d.exportKwh, inverterImport: r.e_import_day, inverterExport: r.e_export_day };
      break;
    }
  }

  const evRows = db
    .prepare('SELECT code, campaign, name, start_at, end_at, participant, auto_result, auto_message, gone_at FROM octopus_events ORDER BY start_at DESC LIMIT 80')
    .all() as {
    code: string;
    campaign: string;
    name: string;
    start_at: number;
    end_at: number;
    participant: number;
    auto_result: string | null;
    auto_message: string | null;
    gone_at: number | null;
  }[];
  const schedStatus = db.prepare("SELECT status FROM schedule WHERE kind = ? AND event_start = ? AND event_end = ? AND status != 'cancelled' ORDER BY id DESC LIMIT 1").pluck();
  const events: OctopusEvent[] = evRows.map((e) => {
    const scheduled = (schedStatus.get(eventKind(e.campaign), e.start_at, e.end_at) as string | undefined) ?? null;
    const minutes = (e.end_at - e.start_at) / 60_000;
    return {
      code: e.code,
      campaign: e.campaign,
      name: e.name,
      startAt: e.start_at,
      endAt: e.end_at,
      participant: !!e.participant,
      scheduled,
      addable: !scheduled && !e.gone_at && e.start_at > now && validLength(minutes) && londonDay(e.start_at) === londonDay(e.end_at - 1),
      auto: e.auto_result && e.auto_result !== 'past' ? { result: e.auto_result, message: e.auto_message } : null,
      gone: e.gone_at != null,
    };
  });

  return {
    configured: !!acct || !!sync,
    sync,
    tariffs,
    balance: balance ? { pence: balance.value.pence, at: balance.ts } : null,
    octoplus,
    latest,
    periods,
    daily,
    monthly,
    meterVsInverter,
    upcoming: events.filter((e) => e.endAt > now).sort((a, b) => a.startAt - b.startAt),
    past: events.filter((e) => e.endAt <= now).slice(0, 8),
  };
}
