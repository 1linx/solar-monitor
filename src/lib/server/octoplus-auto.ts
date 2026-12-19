import type Database from 'better-sqlite3';
import { londonDay, londonHHMM } from '#lib/london.ts';
import { MAX_DAYS_AHEAD, MAX_EVENT_MIN, MIN_EVENT_MIN, validLength, type EventKind } from '#lib/schedule.ts';
import { pushConfig, sendPush, type PushMessage, type Sender } from './push.ts';
import type { SessionChange } from './octopus-sessions.ts';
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
}

/** Schedule every event not dealt with yet. Events already under way or over are just marked. */
export function handleNewEvents(db: Database.Database, now = Date.now()): HandledEvent[] {
  const rows = db.prepare('SELECT code, campaign, name, start_at, end_at FROM octopus_events WHERE handled_at IS NULL AND gone_at IS NULL ORDER BY start_at').all() as {
    code: string;
    campaign: string;
    name: string;
    start_at: number;
    end_at: number;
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
    const base = { code: r.code, campaign: r.campaign, name: r.name, startAt: r.start_at, endAt: r.end_at };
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

function eventTitle(e: { campaign: string; name: string; startAt: number; endAt: number }) {
  const what = CAMPAIGN_TITLE[e.campaign] ?? (/free/i.test(e.campaign) ? 'Free electricity' : /saving/i.test(e.campaign) ? 'Saving Session' : e.name);
  return `${what}: ${dayFmt.format(e.startAt)}, ${londonHHMM(e.startAt)}–${londonHHMM(e.endAt)}`;
}

export function eventMessage(h: HandledEvent, writesEnabled: boolean): PushMessage {
  const off = writesEnabled ? '' : ' Control is switched off on the collector, so it won’t run until that’s on.';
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
        ? 'Cancelled in the Octopus app, so its charge is off the schedule.'
        : 'Moved in the Octopus app; the schedule follows it.';
    await sendPush(db, { title: eventTitle(c), body, url: '/schedule', tag: `event-${c.code}` }, { ttlSeconds: 12 * 3600, now });
  }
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
