import type Database from 'better-sqlite3';
import type { ControlCommand, ControlEvent } from '../../../collector/schema.ts';
import { LIMITS } from '../../../collector/control.ts';
import type { LogEntry } from '../types.ts';
import { applyScheduleOutcome } from './schedule.ts';

/**
 * The website's half of grid-charge control.
 *
 * A button press inserts a 'pending' row in control_log. The next push from the collector picks it
 * up (status 'sent'), and a later push reports the outcome ('done' / 'failed'). The collector can't
 * be reached directly (it's behind the home router), so commands ride on its own requests.
 * The same table is the permanent record of every charge, including automatic stops.
 */

/** A command not collected within this time is expired, never sent late. Matches the collector. */
export const COMMAND_TTL_MS = 120_000;
/** A sent command with no reported outcome after this is marked failed. */
const RESULT_TIMEOUT_MS = 5 * 60_000;
/** The collector must have pushed this recently for a button press to be accepted. */
const COLLECTOR_FRESH_MS = 90_000;


function setState(db: Database.Database, key: string, value: string, now: number) {
  db.prepare(
    'INSERT INTO collector_state (key, value, ts) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts',
  ).run(key, value, now);
}

/** Mark stale rows: unclaimed commands expire; claimed ones with no outcome fail. */
export function sweep(db: Database.Database, now = Date.now()) {
  db.prepare(
    "UPDATE control_log SET status = 'expired', finished_at = ?, message = 'The collector did not pick this up in time (offline?). Nothing was changed.' WHERE status = 'pending' AND created_at < ?",
  ).run(now, now - COMMAND_TTL_MS);
  db.prepare(
    "UPDATE control_log SET status = 'failed', finished_at = ?, message = 'No result came back from the collector. Check the inverter state before trying again.' WHERE status = 'sent' AND sent_at < ?",
  ).run(now, now - RESULT_TIMEOUT_MS);
}

export type RequestResult = { ok: true; id: number } | { ok: false; error: string };

/** A button press. Validates, checks the collector can act on it, and queues it. */
export function requestCommand(
  db: Database.Database,
  req: { action: 'charge_start'; minutes: number; targetSoc: number } | { action: 'charge_stop' },
  clientIp: string | null,
  now = Date.now(),
): RequestResult {
  sweep(db, now);
  const state = (k: string) =>
    db.prepare('SELECT value, ts FROM collector_state WHERE key = ?').get(k) as { value: string; ts: number } | undefined;
  if (state('writes_enabled')?.value !== 'true') {
    return { ok: false, error: 'Control is switched off on the collector. Set ENABLE_WRITES=true in the Portainer stack first.' };
  }
  const lastIngest = Number(state('last_ingest')?.value ?? 0);
  if (now - lastIngest > COLLECTOR_FRESH_MS) {
    return { ok: false, error: "The collector hasn't been in touch for a while, so it couldn't carry this out. Try again once it's live." };
  }
  const busy = db.prepare("SELECT count(*) FROM control_log WHERE status IN ('pending', 'sent')").pluck().get() as number;
  if (busy) return { ok: false, error: 'Another command is still in progress. Wait for its result.' };

  let params: string | null = null;
  if (req.action === 'charge_start') {
    const minutes = Math.round(Number(req.minutes));
    const targetSoc = Math.round(Number(req.targetSoc));
    if (!(minutes >= LIMITS.minMinutes && minutes <= LIMITS.maxMinutes)) return { ok: false, error: 'Pick a duration between 15 minutes and 6 hours.' };
    if (!(targetSoc >= LIMITS.minSoc && targetSoc <= LIMITS.maxSoc)) return { ok: false, error: 'Pick a target between 20% and 100%.' };
    params = JSON.stringify({ minutes, targetSoc });
  } else if (req.action !== 'charge_stop') {
    return { ok: false, error: 'Unknown action.' };
  }
  const id = db
    .prepare("INSERT INTO control_log (created_at, source, action, params, status, client_ip) VALUES (?, 'app', ?, ?, 'pending', ?)")
    .run(now, req.action, params, clientIp?.slice(0, 64) ?? null).lastInsertRowid as number;
  return { ok: true, id };
}

/** Called by ingest: hand pending commands to the collector, oldest first. */
export function takeCommands(db: Database.Database, now = Date.now()): ControlCommand[] {
  sweep(db, now);
  const rows = db
    .prepare("SELECT id, action, params, created_at FROM control_log WHERE status = 'pending' ORDER BY id")
    .all() as { id: number; action: string; params: string | null; created_at: number }[];
  const out: ControlCommand[] = [];
  const mark = db.prepare("UPDATE control_log SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'pending'");
  for (const r of rows) {
    if (!mark.run(now, r.id).changes) continue;
    if (r.action === 'charge_start') {
      const p = JSON.parse(r.params ?? '{}') as { minutes: number; targetSoc: number };
      out.push({ id: r.id, action: 'charge_start', minutes: p.minutes, targetSoc: p.targetSoc, createdAt: r.created_at });
    } else {
      out.push({ id: r.id, action: 'charge_stop', createdAt: r.created_at });
    }
  }
  return out;
}

const EVENT_ACTIONS = [
  'charge_start', 'charge_stop', 'auto_stop',
  'schedule_start', 'schedule_end', 'schedule_cancel', 'schedule_fail', 'schedule_missed',
];

/** Validate control events from the collector (authenticated, but still checked). */
export function parseEvents(input: unknown): ControlEvent[] | string {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 100) return 'controlEvents must be an array of at most 100';
  const out: ControlEvent[] = [];
  for (const e of input) {
    if (typeof e !== 'object' || e === null) return 'bad control event';
    const o = e as Record<string, unknown>;
    const id = (v: unknown) => v === null || v === undefined || (Number.isInteger(v) && (v as number) > 0);
    if (!id(o.commandId) || !id(o.scheduleId)) return 'bad commandId/scheduleId';
    if (typeof o.at !== 'number' || !Number.isFinite(o.at)) return 'bad event time';
    if (typeof o.action !== 'string' || !EVENT_ACTIONS.includes(o.action)) return 'bad action';
    if (typeof o.ok !== 'boolean' || typeof o.message !== 'string') return 'bad event';
    out.push({
      commandId: (o.commandId as number | null | undefined) ?? null,
      scheduleId: (o.scheduleId as number | null | undefined) ?? null,
      at: o.at,
      action: o.action,
      ok: o.ok,
      message: o.message.slice(0, 500),
    });
  }
  return out;
}

/** Called by ingest: record outcomes. Command results update their row; automatic stops get a new one. */
export function recordEvents(db: Database.Database, events: ControlEvent[], now = Date.now()) {
  const finish = db.prepare(
    "UPDATE control_log SET status = ?, finished_at = ?, message = ? WHERE id = ? AND source = 'app' AND action = ? AND status IN ('pending', 'sent', 'failed')",
  );
  const insert = db.prepare(
    "INSERT INTO control_log (created_at, source, action, params, status, finished_at, message) VALUES (?, 'collector', ?, ?, ?, ?, ?)",
  );
  for (const e of events) {
    const at = Math.min(e.at, now);
    if (e.action.startsWith('schedule_')) {
      if (e.scheduleId) applyScheduleOutcome(db, { scheduleId: e.scheduleId, action: e.action, ok: e.ok, message: e.message, at });
      continue;
    }
    if (e.action !== 'auto_stop' && e.commandId !== null) {
      if (finish.run(e.ok ? 'done' : 'failed', at, e.message, e.commandId, e.action).changes) continue;
    }
    insert.run(at, e.action, e.commandId ? JSON.stringify({ commandId: e.commandId }) : null, e.ok ? 'done' : 'failed', at, e.message);
  }
}

/** Called by ingest: remember whether the collector accepts commands, and the inverter's charge settings. */
export function recordCollectorControl(db: Database.Database, writesEnabled: unknown, control: unknown, now = Date.now()) {
  if (typeof writesEnabled === 'boolean') setState(db, 'writes_enabled', String(writesEnabled), now);
  if (control !== undefined && typeof control === 'object') {
    const json = JSON.stringify(control);
    if (json.length <= 8_000) setState(db, 'control', json, now);
  }
}

export function recentLog(db: Database.Database, limit = 15): LogEntry[] {
  const rows = db
    .prepare('SELECT id, created_at, source, action, params, status, finished_at, message FROM control_log ORDER BY id DESC LIMIT ?')
    .all(limit) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: r.id as number,
    createdAt: r.created_at as number,
    source: r.source as LogEntry['source'],
    action: r.action as string,
    params: r.params ? (JSON.parse(r.params as string) as LogEntry['params']) : null,
    status: r.status as LogEntry['status'],
    finishedAt: (r.finished_at as number | null) ?? null,
    message: (r.message as string | null) ?? null,
  }));
}
