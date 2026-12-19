import type Database from 'better-sqlite3';
import { londonDay, londonHHMM } from '#lib/london.ts';
import { serverConfig } from './config.ts';
import { getState, setState, type TariffInfo } from './octopus.ts';
import type { HappySlot, SessionsState } from './octopus-sessions.ts';
import { sendPush, pushConfig } from './push.ts';

/**
 * Which Weekend Happy Hours are worth your tokens? During one, everything imported is free: the house's use
 * for that hour, plus whatever the battery can take (it charges at up to CHARGE_KW). Solar that hour covers
 * some of that anyway, so it doesn't count. Each slot is scored from your usual use at that time of day,
 * and the best ones your tokens allow are suggested (at most two a day, Octopus's limit).
 *
 * Booking stays with you, in the Octopus app; once booked, a Happy Hour is scheduled automatically.
 */

/** Grid charging tops out around 3.4 kW (6.4 kWh from empty in under two hours). */
export const CHARGE_KW = 3.4;
export const MAX_PER_DAY = 2;
const PROFILE_DAYS = 28;
const DEFAULT_LOAD_KWH = 0.4;
const DEFAULT_SOC = 30;

export interface HourProfile {
  loadKwh: number;
  pvKwh: number;
  soc: number;
}
export interface UsageProfile {
  source: 'inverter' | 'meter' | 'default';
  days: number;
  weekendOnly: boolean;
  hours: HourProfile[]; // 24, London hour of day
}

const hourOf = (t: number) => Number(londonHHMM(t).slice(0, 2));
const isWeekend = (day: string) => {
  const d = new Date(`${day}T12:00:00Z`).getUTCDay();
  return d === 0 || d === 6;
};

/** Average use by hour of day: weekends only once there are a couple, else every day. */
export function usageProfile(db: Database.Database, now = Date.now()): UsageProfile {
  const from = now - PROFILE_DAYS * 86_400_000;
  type Row = { day: string; hour: number; load: number; pv: number; soc: number | null };
  let rows: Row[] = (
    db.prepare('SELECT ts, p_load, p_pv, soc FROM readings_1h WHERE ts >= ? AND ts < ? AND p_load IS NOT NULL').all(from, now) as {
      ts: number;
      p_load: number;
      p_pv: number | null;
      soc: number | null;
    }[]
  ).map((r) => ({ day: londonDay(r.ts), hour: hourOf(r.ts), load: Math.max(0, r.p_load) / 1000, pv: Math.max(0, r.p_pv ?? 0) / 1000, soc: r.soc }));
  let source: UsageProfile['source'] = 'inverter';

  if (new Set(rows.map((r) => r.day)).size < 2) {
    // Not enough inverter history yet: the smart meter's imports are the next best guide to use.
    const hh = db.prepare("SELECT ts, kwh FROM octopus_halfhours WHERE direction = 'import' AND ts >= ? AND ts < ?").all(now - 56 * 86_400_000, now) as { ts: number; kwh: number }[];
    const byHour = new Map<string, Row>();
    for (const h of hh) {
      const key = `${londonDay(h.ts)} ${hourOf(h.ts)}`;
      const r = byHour.get(key) ?? { day: londonDay(h.ts), hour: hourOf(h.ts), load: 0, pv: 0, soc: null };
      r.load += h.kwh;
      byHour.set(key, r);
    }
    rows = [...byHour.values()];
    source = rows.length ? 'meter' : 'default';
  }

  const weekendDays = new Set(rows.filter((r) => isWeekend(r.day)).map((r) => r.day));
  const weekendOnly = weekendDays.size >= 2;
  if (weekendOnly) rows = rows.filter((r) => isWeekend(r.day));
  const days = new Set(rows.map((r) => r.day)).size;

  const sum = Array.from({ length: 24 }, () => ({ n: 0, load: 0, pv: 0, socN: 0, soc: 0 }));
  for (const r of rows) {
    const s = sum[r.hour]!;
    s.n++;
    s.load += r.load;
    s.pv += r.pv;
    if (r.soc != null) {
      s.socN++;
      s.soc += r.soc;
    }
  }
  const all = sum.reduce((a, s) => ({ n: a.n + s.n, load: a.load + s.load, socN: a.socN + s.socN, soc: a.soc + s.soc }), { n: 0, load: 0, socN: 0, soc: 0 });
  const meanLoad = all.n ? all.load / all.n : DEFAULT_LOAD_KWH;
  const meanSoc = all.socN ? all.soc / all.socN : DEFAULT_SOC;
  return {
    source,
    days,
    weekendOnly,
    hours: sum.map((s) => ({ loadKwh: s.n ? s.load / s.n : meanLoad, pvKwh: s.n ? s.pv / s.n : 0, soc: s.socN ? s.soc / s.socN : meanSoc })),
  };
}

export interface SlotEstimate {
  freeKwh: number;
  loadKwh: number;
  chargeKwh: number;
  pvKwh: number;
}

/**
 * Free energy from one Happy Hour. `after`: the end of an earlier Happy Hour that day, which leaves the battery
 * full; it only has room for what the house has used since.
 */
export function estimateSlot(slot: { startAt: number; endAt: number }, p: UsageProfile, after: number | null = null, batteryKwh = serverConfig.batteryKwh): SlotEstimate {
  const h = p.hours[hourOf(slot.startAt)]!;
  const hours = (slot.endAt - slot.startAt) / 3_600_000;
  let room = ((100 - h.soc) / 100) * batteryKwh;
  if (after != null && after <= slot.startAt) {
    let used = 0;
    for (let t = after; t < slot.startAt; t += 3_600_000) used += p.hours[hourOf(t)]!.loadKwh * Math.min(1, (slot.startAt - t) / 3_600_000);
    room = Math.min(room, used);
  }
  const loadKwh = h.loadKwh * hours;
  const pvKwh = h.pvKwh * hours;
  const chargeKwh = Math.max(0, Math.min(room, CHARGE_KW * (hours - 2 / 60)));
  return { freeKwh: Math.max(0, loadKwh + chargeKwh - pvKwh), loadKwh, chargeKwh, pvKwh };
}

export interface SlotSuggestion extends HappySlot, SlotEstimate {
  pence: number | null;
  suggested: boolean;
  full: boolean;
}

export interface HappyHoursView {
  joinedCampaign: boolean;
  tokenBalance: number;
  at: number;
  unitPence: number | null;
  profile: Omit<UsageProfile, 'hours'>;
  slots: SlotSuggestion[];
  booked: { code: string; startAt: number; endAt: number }[];
  unknownTypes: string[];
}

export function happyHours(db: Database.Database, now = Date.now()): HappyHoursView | null {
  const st = getState<SessionsState>(db, 'sessions');
  if (!st) return null;
  const s = st.value;
  const profile = usageProfile(db, now);
  const unitPence = getState<TariffInfo[]>(db, 'tariffs')?.value.find((t) => t.direction === 'import')?.unitPence ?? null;
  const booked = db
    .prepare("SELECT code, start_at AS startAt, end_at AS endAt FROM octopus_events WHERE campaign = 'happy_hour' AND gone_at IS NULL AND end_at > ? ORDER BY start_at")
    .all(now) as { code: string; startAt: number; endAt: number }[];

  const slots = s.slots.filter((x) => x.startAt > now);
  const full = (x: HappySlot) => /full|sold|closed|unavailable/i.test(x.capacity ?? '');
  type Span = { id?: string; startAt: number; endAt: number };
  const sameDay = (a: Span, b: Span) => londonDay(a.startAt) === londonDay(b.startAt);
  /** Each hour of a day's set, in time order: an earlier one leaves the battery full for the next. */
  const dayPlan = (set: Span[]) => {
    const out = new Map<Span, SlotEstimate>();
    let prevEnd: number | null = null;
    for (const x of [...set].sort((a, b) => a.startAt - b.startAt)) {
      out.set(x, estimateSlot(x, profile, prevEnd));
      prevEnd = x.endAt;
    }
    return out;
  };
  const dayTotal = (set: Span[]) => [...dayPlan(set).values()].reduce((a, e) => a + e.freeKwh, 0);

  // Greedy: add the slot that adds the most free energy to its day (given what's booked or picked), while tokens last.
  const taken: Span[] = [...booked];
  const pickedIds = new Set<string>();
  let tokens = s.tokenBalance;
  let pool = slots.filter((x) => !full(x));
  while (pool.length) {
    const scored = pool
      .map((x) => {
        const day = taken.filter((t) => sameDay(t, x));
        return { x, day, gain: dayTotal([...day, x]) - dayTotal(day) };
      })
      .sort((a, b) => b.gain - a.gain);
    const best = scored[0]!;
    pool = pool.filter((x) => x.id !== best.x.id);
    if (best.x.tokenCost > tokens || best.day.length >= MAX_PER_DAY || best.gain <= 0.05) continue;
    taken.push(best.x);
    pickedIds.add(best.x.id);
    tokens -= best.x.tokenCost;
  }
  // What each slot is worth: picked ones as part of their day's plan; others as if added to it.
  const estimates = new Map<string, SlotEstimate>();
  for (const x of slots) {
    const day = taken.filter((t) => sameDay(t, x) && t !== x);
    const plan = dayPlan([...day, x]);
    const mine = [...plan.entries()].find(([k]) => k === x)?.[1] ?? estimateSlot(x, profile);
    estimates.set(x.id, mine);
  }

  return {
    joinedCampaign: s.joinedCampaign,
    tokenBalance: s.tokenBalance,
    at: st.ts,
    unitPence,
    profile: { source: profile.source, days: profile.days, weekendOnly: profile.weekendOnly },
    slots: slots.map((x) => {
      const e = estimates.get(x.id)!;
      return { ...x, ...e, pence: unitPence == null ? null : e.freeKwh * unitPence, suggested: pickedIds.has(x.id), full: full(x) };
    }),
    booked,
    unknownTypes: s.unknownTypes,
  };
}

const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short' });
const slotText = (x: SlotSuggestion) =>
  `${dayFmt.format(x.startAt)} ${londonHHMM(x.startAt)}–${londonHHMM(x.endAt)}, about ${x.freeKwh.toFixed(1)} kWh free${x.pence != null ? ` (£${(x.pence / 100).toFixed(2)})` : ''}`;

/** When new Happy Hour slots appear (usually Thursdays), say which are worth booking. Once per batch. */
export async function notifyNewSlots(db: Database.Database, now = Date.now()) {
  const v = happyHours(db, now);
  if (!v || !pushConfig()) return;
  const seen = new Set(getState<string[]>(db, 'happy_seen')?.value ?? []);
  const fresh = v.slots.filter((x) => !seen.has(x.id));
  setState(db, 'happy_seen', v.slots.map((x) => x.id), now);
  const picks = v.slots.filter((x) => x.suggested);
  if (!fresh.length || !picks.length) return;
  const hours = Math.floor(v.tokenBalance / (picks[0]!.tokenCost || 1));
  await sendPush(
    db,
    {
      title: 'Happy Hours are out',
      body: `Best: ${picks.map(slotText).join('; ')}. You have ${v.tokenBalance} tokens (${hours} hour${hours === 1 ? '' : 's'}). Book in the Octopus app and it’ll be scheduled here.`,
      url: '/octopus',
      tag: 'happy-slots',
    },
    { ttlSeconds: 12 * 3600, now },
  );
}
