import type Database from 'better-sqlite3';
import { londonDay, londonHHMM } from '#lib/london.ts';
import { MAX_DAYS_AHEAD, MAX_EVENT_MIN, MIN_EVENT_MIN, validLength, type EventKind } from '#lib/schedule.ts';
import { pushConfig, sendPush, type PushMessage, type Sender } from './push.ts';
import type { JoinFailure, SessionChange } from './octopus-sessions.ts';
import { addEvent } from './schedule.ts';

/**
 * Every new Octoplus event is worth having, so each one is added to the schedule as soon as
 * the sync first sees it, once. Removing it from the schedule afterwards is respected: it
 * isn't added back. A notification then says what was scheduled, or why it couldn't be.
 */

/** Saving Sessions (use less) want a full battery before they start; free sessions charge during. */
export function eventKind(campaign: string): EventKind {
  return /saving|turn.?down|power.?down/i.test(campaign) ? 'low' : 'free';
}

export function eventToSchedule(e: { startAt: number; endAt: number; campaign?: string }) {
  return {
    kind: eventKind(e.campaign ?? ''),
    day: londonDay(e.startAt),
    time: londonHHMM(e.startAt),
    minutes: Math.round((e.endAt - e.startAt) / 60_000),
  };
}

export interface HandledEvent {
  code: string;
  campaign: string;
  name: string;
  startAt: number;
  endAt: number;
  result: 'scheduled' | 'already' | 'failed';
  message: string;
  /** Joined automatically by this site (Saving Sessions). */
  autoJoined?: boolean;
}

/** Schedule every event not dealt with yet. Events already under way or over are just marked. */
export function handleNewEvents(db: Database.Database, now = Date.now()): HandledEvent[] {
  const rows = db
    .prepare('SELECT code, campaign, name, start_at, end_at, auto_joined FROM octopus_events WHERE handled_at IS NULL AND gone_at IS NULL ORDER BY start_at')
    .all() as {
    code: string;
    campaign: string;
    name: string;
    start_at: number;
    end_at: number;
    auto_joined: number;
  }[];
  const mark = db.prepare('UPDATE octopus_events SET handled_at = ?, auto_result = ?, auto_message = ? WHERE code = ?');
  const existing = db.prepare(
    "SELECT charge_start, charge_end FROM schedule WHERE kind = ? AND event_start = ? AND event_end = ? AND status != 'cancelled' ORDER BY id DESC LIMIT 1",
  );
  const byId = db.prepare('SELECT charge_start, charge_end, message FROM schedule WHERE id = ?');
  const out: HandledEvent[] = [];

  for (const r of rows) {
    if (r.start_at <= now) {
      mark.run(now, 'past', null, r.code);
      continue;
    }
    // Further ahead than the schedule takes: leave it for a later sync.
    if (r.start_at - now > MAX_DAYS_AHEAD * 86_400_000 - 3_600_000) continue;
    const base = { code: r.code, campaign: r.campaign, name: r.name, startAt: r.start_at, endAt: r.end_at, autoJoined: !!r.auto_joined };
    const input = eventToSchedule({ startAt: r.start_at, endAt: r.end_at, campaign: r.campaign });
    let h: HandledEvent;
    const have = existing.get(input.kind, r.start_at, r.end_at) as { charge_start: number; charge_end: number } | undefined;
    if (have) {
      h = { ...base, result: 'already', message: `charging ${londonHHMM(have.charge_start)}–${londonHHMM(have.charge_end)}` };
    } else if (!validLength(input.minutes)) {
      h = { ...base, result: 'failed', message: `It lasts ${input.minutes} minutes; the schedule handles ${MIN_EVENT_MIN} minutes to ${MAX_EVENT_MIN / 60} hours.` };
    } else {
      const res = addEvent(db, input, now);
      if (res.ok) {
        const s = byId.get(res.id) as { charge_start: number; charge_end: number; message: string | null };
        h = { ...base, result: 'scheduled', message: `charging ${londonHHMM(s.charge_start)}–${londonHHMM(s.charge_end)}${s.message ? ` (${s.message})` : ''}` };
      } else {
        h = { ...base, result: 'failed', message: res.error };
      }
    }
    mark.run(now, h.result, h.message, r.code);
    out.push(h);
  }
  return out;
}

const CAMPAIGN_TITLE: Record<string, string> = { happy_hour: 'Happy Hour', power_up: 'Power Up', saving_session: 'Saving Session' };

const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short' });

export function eventTitle(e: { campaign: string; name: string; startAt: number; endAt: number }) {
  const what = CAMPAIGN_TITLE[e.campaign] ?? (/free/i.test(e.campaign) ? 'Free electricity' : /saving/i.test(e.campaign) ? 'Saving Session' : e.name);
  return `${what}: ${dayFmt.format(e.startAt)}, ${londonHHMM(e.startAt)}–${londonHHMM(e.endAt)}`;
}

export function eventMessage(h: HandledEvent, writesEnabled: boolean): PushMessage {
  const off = writesEnabled ? '' : ' Control is switched off on the collector, so it won’t run until that’s on.';
  if (eventKind(h.campaign) === 'low') {
    // Saving Session: the point is to use less, so say so first.
    const joined = h.autoJoined ? 'Joined automatically. ' : '';
    const charge = h.result === 'failed' ? `Couldn’t schedule a charge first: ${h.message}` : `Battery ${h.message} so the house can run on it.${off}`;
    return {
      title: eventTitle(h),
      body: `${joined}Use as little power as you can ${londonHHMM(h.startAt)}–${londonHHMM(h.endAt)}. ${charge}`,
      url: h.result === 'failed' ? '/octopus' : '/schedule',
      tag: `event-${h.code}`,
    };
  }
  const body =
    h.result === 'failed'
      ? `Couldn’t add it to the schedule: ${h.message} Open the Octopus tab to sort it out.`
      : h.result === 'already'
        ? `Already in your schedule, ${h.message}.${off}`
        : `Added to your schedule, ${h.message}.${off}`;
  return { title: eventTitle(h), body, url: h.result === 'failed' ? '/octopus' : '/schedule', tag: `event-${h.code}` };
}

/** A booking cancelled or moved in the Octopus app. */
export async function notifyChanges(db: Database.Database, changes: SessionChange[], now = Date.now()) {
  if (!changes.length || !pushConfig()) return;
  for (const c of changes) {
    const body =
      c.kind === 'cancelled'
        ? 'Booking cancelled, so its charge is off the schedule.'
        : 'Moved by Octopus; the schedule follows it.';
    await sendPush(db, { title: eventTitle(c), body, url: '/schedule', tag: `event-${c.code}` }, { ttlSeconds: 12 * 3600, now });
  }
}

/** A Saving Session this site couldn't join (told once, on the first failure). */
export async function notifyJoinFailures(db: Database.Database, failures: JoinFailure[], now = Date.now()) {
  if (!pushConfig()) return;
  for (const f of failures.filter((x) => x.first))
    await sendPush(
      db,
      {
        title: eventTitle({ campaign: 'saving_session', name: 'Saving Session', startAt: f.startAt, endAt: f.endAt }),
        body: `Couldn’t join it automatically (${f.error}); it’ll try twice more. You can join in the Octopus app, and the charge will follow.`,
        url: '/octopus',
        tag: `join-${f.id}`,
      },
      { ttlSeconds: Math.max(60, Math.round((f.startAt - now) / 1000)), now },
    );
}

export const REMIND_BEFORE = 15 * 60_000;

/** Shortly before a Saving Session: a reminder to use less, with the battery level. Once per session. */
export async function remindSessions(db: Database.Database, now = Date.now()) {
  const due = db
    .prepare(
      "SELECT code, campaign, name, start_at, end_at FROM octopus_events WHERE campaign = 'saving_session' AND gone_at IS NULL AND reminded_at IS NULL AND start_at > ? AND start_at <= ?",
    )
    .all(now, now + REMIND_BEFORE) as { code: string; campaign: string; name: string; start_at: number; end_at: number }[];
  if (!due.length) return 0;
  const soc = db.prepare('SELECT soc FROM readings WHERE ts > ? ORDER BY ts DESC LIMIT 1').pluck().get(now - 15 * 60_000) as number | undefined;
  for (const d of due) {
    db.prepare('UPDATE octopus_events SET reminded_at = ? WHERE code = ?').run(now, d.code);
    if (!pushConfig()) continue;
    await sendPush(
      db,
      {
        title: `Saving Session at ${londonHHMM(d.start_at)}`,
        body: `Use as little power as you can until ${londonHHMM(d.end_at)}.${soc != null ? ` Battery ${Math.round(soc)}%.` : ''}`,
        url: '/',
        tag: `remind-${d.code}`,
      },
      { ttlSeconds: Math.max(60, Math.round((d.end_at - now) / 1000)), now },
    );
  }
  return due.length;
}

/** One notification per new event. Kept until the event starts (at most a day) if the phone is off. */
export async function notifyEvents(db: Database.Database, handled: HandledEvent[], now = Date.now(), sender?: Sender) {
  if (!handled.length || !pushConfig()) return;
  const writes = db.prepare("SELECT value FROM collector_state WHERE key = 'writes_enabled'").pluck().get() === 'true';
  for (const h of handled) {
    const ttlSeconds = Math.max(60, Math.min(86_400, Math.round((h.startAt - now) / 1000)));
    await sendPush(db, eventMessage(h, writes), { ttlSeconds, sender, now });
  }
}
