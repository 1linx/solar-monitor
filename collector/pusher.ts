/**
 * Pushes locally stored readings to the web app (Scaleway) over HTTPS.
 *
 * - The local SQLite is the buffer: rows are only marked pushed (cursor advanced) after a 2xx.
 * - On outage it backs off (5 s → 5 min) and then drains the backlog in batches.
 * - Sends a heartbeat every 30 s even with nothing new, so the site can tell
 *   "collector can't reach the inverter" from "collector can't reach us".
 * - Only ever makes outbound requests; the NAS needs no open ports.
 * - Control: each push carries the charge settings and any command outcomes (from a persisted
 *   outbox, so none are lost in an outage); the response may carry new commands.
 */
import type Database from 'better-sqlite3';
import { log } from './log.js';
import { INGEST_MAX_ROWS, type ControlCommand, type ControlEvent, type IngestPayload, type IngestResponse, type Reading, type ScheduleItem } from './schema.js';

export type PusherHooks = {
  /** Extra collector fields for each push (writes enabled, charge state). */
  status?: () => { writesEnabled: boolean; control: unknown };
  /** Called with commands from the website. */
  onCommands?: (commands: ControlCommand[]) => void;
  /** Called with the full list of planned charges on every successful push. */
  onSchedule?: (items: ScheduleItem[]) => void;
};

const HEARTBEAT_MS = 30_000;
const MIN_BACKOFF = 5_000;
const MAX_BACKOFF = 300_000;

export class Pusher {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private again = false;
  private backoff = 0;
  private failures = 0;
  private lastPushAt = 0;
  private stopped = false;

  private selectBatch;
  private countBacklog;
  private getState;
  private setState;

  constructor(
    private db: Database.Database,
    private url: string,
    private token: string,
    private hooks: PusherHooks = {},
  ) {
    this.selectBatch = db.prepare(`SELECT * FROM readings WHERE ts > ? ORDER BY ts LIMIT ${INGEST_MAX_ROWS}`);
    this.countBacklog = db.prepare('SELECT COUNT(*) FROM readings WHERE ts > ?').pluck();
    this.getState = db.prepare('SELECT value, ts FROM collector_state WHERE key = ?');
    this.setState = db.prepare(
      'INSERT INTO collector_state (key, value, ts) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts',
    );
  }

  start() {
    log.info(`push: sending readings to ${new URL(this.url).origin}`);
    this.schedule(0);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** Call after inserting a reading: push now unless we're backing off. */
  kick() {
    if (this.backoff > 0) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.schedule(0);
  }

  private cursor(): number {
    const row = this.getState.get('push_cursor') as { value: string } | undefined;
    return row ? Number(row.value) : 0;
  }

  private state(key: string): { value: string; ts: number } | undefined {
    return this.getState.get(key) as { value: string; ts: number } | undefined;
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run(), ms);
  }

  private async run() {
    if (this.running) return;
    this.running = true;
    let more = false;
    try {
      const cursor = this.cursor();
      const rows = this.selectBatch.all(cursor) as Reading[];
      const due = rows.length > 0 || Date.now() - this.lastPushAt >= HEARTBEAT_MS;
      if (due) {
        await this.send(rows, cursor);
        more = rows.length === INGEST_MAX_ROWS;
      }
      if (this.failures > 0) {
        log.info(`push: recovered after ${this.failures} failed attempt(s)`);
      }
      this.failures = 0;
      this.backoff = 0;
    } catch (e) {
      this.failures++;
      this.backoff = this.backoff ? Math.min(this.backoff * 2, MAX_BACKOFF) : MIN_BACKOFF;
      if (this.failures === 1 || this.failures % 10 === 0) {
        log.warn(`push: failed (${this.failures}x): ${(e as Error).message}; retrying in ${this.backoff / 1000}s`);
      }
    } finally {
      this.running = false;
    }

    if (this.backoff > 0) return this.schedule(this.backoff);
    if (more || this.again) {
      this.again = false;
      return this.schedule(0);
    }
    this.schedule(HEARTBEAT_MS);
  }

  private async send(rows: Reading[], cursor: number) {
    const lastError = this.state('last_error');
    const lastSuccess = this.state('last_success');
    const payload: IngestPayload = {
      collector: {
        connection: this.state('connection')?.value ?? null,
        lastSuccess: lastSuccess ? Number(lastSuccess.value) : null,
        lastError: lastError?.value ?? null,
        lastErrorAt: lastError?.ts ?? null,
        backlog: (this.countBacklog.get(cursor) as number) - rows.length,
        ...this.hooks.status?.(),
      },
      readings: rows,
    };
    const events = this.outbox();
    if (events.length) payload.controlEvents = events;

    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`HTTP ${res.status} ${body}`);
    }
    this.lastPushAt = Date.now();
    if (events.length) this.dropFromOutbox(events.length);
    const reply = (await res.json().catch(() => null)) as IngestResponse | null;
    if (reply?.commands?.length) this.hooks.onCommands?.(reply.commands);
    if (Array.isArray(reply?.schedule)) this.hooks.onSchedule?.(reply.schedule);
    if (rows.length) {
      this.setState.run('push_cursor', String(rows[rows.length - 1]!.ts), Date.now());
      log.debug(`push: sent ${rows.length} reading(s)`);
    }
  }

  /** Queue a control event for the website. Persisted, so it survives restarts and outages. */
  report(event: ControlEvent) {
    const list = this.outbox();
    list.push(event);
    this.setState.run('control_outbox', JSON.stringify(list.slice(-100)), Date.now());
    this.kick();
  }

  private outbox(): ControlEvent[] {
    try {
      return JSON.parse(this.state('control_outbox')?.value ?? '[]') as ControlEvent[];
    } catch {
      return [];
    }
  }

  private dropFromOutbox(n: number) {
    this.setState.run('control_outbox', JSON.stringify(this.outbox().slice(n)), Date.now());
  }
}
