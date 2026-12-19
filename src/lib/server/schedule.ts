import type Database from 'better-sqlite3';
import type { ScheduleItem } from '../../../collector/schema.ts';
import { KIND_LABEL, planEvent, type EventKind } from '../schedule.ts';
import type { ScheduledEvent } from '../types.ts';
import { londonHHMM } from '../london.ts';

/** A planned charge still 'scheduled' this long after its window should have ended is marked missed. */
const MISSED_AFTER_MS = 15 * 60_000;

const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short' });
const describe = (kind: EventKind, start: number, end: number) =>
  `${KIND_LABEL[kind]} ${dayFmt.format(start)} ${londonHHMM(start)}–${londonHHMM(end)}`;

function log(db: Database.Database, action: string, params: object, message: string, now: number, source: 'app' | 'collector' = 'app', ok = true) {
  db.prepare(
    'INSERT INTO control_log (created_at, source, action, params, status, finished_at, message) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(now, source, action, JSON.stringify(params), ok ? 'done' : 'failed', now, message);
}

export function sweepSchedule(db: Database.Database, now = Date.now()) {
  db.prepare(
    "UPDATE schedule SET status = 'missed', message = 'No word from the collector (offline at the time?)', updated_at = ? WHERE status = 'scheduled' AND charge_end < ?",
  ).run(now, now - MISSED_AFTER_MS);
}

export type AddResult = { ok: true; id: number } | { ok: false; error: string };

export function addEvent(
  db: Database.Database,
  input: { kind: string; day: string; time: string; minutes: number },
  now = Date.now(),
): AddResult {
  const plan = planEvent(input.kind as EventKind, input.day, input.time, input.minutes, now);
  if (!plan.ok) return plan;
  const kind = input.kind as EventKind;
  sweepSchedule(db, now);

  const clash = db
    .prepare("SELECT kind, event_start, event_end FROM schedule WHERE status IN ('scheduled', 'charging') AND charge_start < ? AND charge_end > ?")
    .get(plan.chargeEnd, plan.chargeStart) as { kind: EventKind; event_start: number; event_end: number } | undefined;
  if (clash) return { ok: false, error: `That overlaps the ${describe(clash.kind, clash.event_start, clash.event_end)} already in the schedule.` };
  const upcoming = db.prepare("SELECT count(*) FROM schedule WHERE status IN ('scheduled', 'charging')").pluck().get() as number;
  if (upcoming >= 20) return { ok: false, error: 'The schedule is full (20 upcoming). Remove one first.' };

  const id = db
    .prepare(
      "INSERT INTO schedule (kind, event_start, event_end, charge_start, charge_end, status, message, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)",
    )
    .run(kind, plan.eventStart, plan.eventEnd, plan.chargeStart, plan.chargeEnd, plan.note, now, now).lastInsertRowid as number;
  log(db, 'schedule_add', { scheduleId: id, kind }, `${describe(kind, plan.eventStart, plan.eventEnd)}: charge ${londonHHMM(plan.chargeStart)}–${londonHHMM(plan.chargeEnd)}`, now);
  return { ok: true, id };
}

export function cancelEvent(db: Database.Database, id: number, now = Date.now()): AddResult {
  const row = db.prepare('SELECT kind, event_start, event_end, status FROM schedule WHERE id = ?').get(id) as
    | { kind: EventKind; event_start: number; event_end: number; status: string }
    | undefined;
  if (!row) return { ok: false, error: 'That event no longer exists.' };
  if (row.status !== 'scheduled' && row.status !== 'charging') return { ok: false, error: 'That event has already finished.' };
  db.prepare("UPDATE schedule SET status = 'cancelled', message = ?, updated_at = ? WHERE id = ?").run(
    row.status === 'charging' ? 'Cancelled while charging; the collector stops it within a few seconds.' : 'Cancelled',
    now,
    id,
  );
  log(db, 'schedule_remove', { scheduleId: id, kind: row.kind }, describe(row.kind, row.event_start, row.event_end), now);
  return { ok: true, id };
}

/** What the collector should carry out: everything not finished or cancelled. */
export function scheduleForCollector(db: Database.Database, now = Date.now()): ScheduleItem[] {
  sweepSchedule(db, now);
  return (
    db
      .prepare("SELECT id, kind, charge_start, charge_end FROM schedule WHERE status IN ('scheduled', 'charging') ORDER BY charge_start")
      .all() as { id: number; kind: EventKind; charge_start: number; charge_end: number }[]
  ).map((r) => ({ id: r.id, kind: r.kind, chargeStart: r.charge_start, chargeEnd: r.charge_end }));
}

const STATUS_FROM: Record<string, string | null> = {
  schedule_start: 'charging',
  schedule_end: 'done',
  schedule_missed: 'missed',
  schedule_cancel: null, // already cancelled by the button
  schedule_fail: null, // still retrying: keep 'scheduled', show the problem
};

/** Apply a scheduled-charge outcome reported by the collector. */
export function applyScheduleOutcome(
  db: Database.Database,
  e: { scheduleId: number; action: string; ok: boolean; message: string; at: number },
) {
  const row = db.prepare('SELECT kind, event_start, event_end, status FROM schedule WHERE id = ?').get(e.scheduleId) as
    | { kind: EventKind; event_start: number; event_end: number; status: string }
    | undefined;
  if (!row) return;
  const next = STATUS_FROM[e.action];
  if (next && row.status !== 'cancelled') {
    db.prepare('UPDATE schedule SET status = ?, message = ?, updated_at = ? WHERE id = ?').run(next, e.message, e.at, e.scheduleId);
  } else {
    db.prepare('UPDATE schedule SET message = ?, updated_at = ? WHERE id = ?').run(e.message, e.at, e.scheduleId);
  }
  log(db, e.action, { scheduleId: e.scheduleId, kind: row.kind }, `${describe(row.kind, row.event_start, row.event_end)}: ${e.message}`, e.at, 'collector', e.ok);
}

export function listSchedule(db: Database.Database, now = Date.now()): { upcoming: ScheduledEvent[]; past: ScheduledEvent[] } {
  sweepSchedule(db, now);
  const map = (r: Record<string, unknown>): ScheduledEvent => ({
    id: r.id as number,
    kind: r.kind as EventKind,
    eventStart: r.event_start as number,
    eventEnd: r.event_end as number,
    chargeStart: r.charge_start as number,
    chargeEnd: r.charge_end as number,
    status: r.status as ScheduledEvent['status'],
    message: (r.message as string | null) ?? null,
  });
  const upcoming = db
    .prepare("SELECT * FROM schedule WHERE status IN ('scheduled', 'charging') ORDER BY event_start")
    .all()
    .map((r) => map(r as Record<string, unknown>));
  const past = db
    .prepare("SELECT * FROM schedule WHERE status NOT IN ('scheduled', 'charging') ORDER BY event_start DESC LIMIT 10")
    .all()
    .map((r) => map(r as Record<string, unknown>));
  return { upcoming, past };
}
