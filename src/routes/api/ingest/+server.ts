import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
  INGEST_MAX_ROWS,
  INSERT_READING_SQL,
  validateReading,
  type ControlCommand,
  type IngestResponse,
  type Reading,
  type ScheduleItem,
} from '../../../../collector/schema.ts';
import { parseEvents, recordCollectorControl, recordEvents, takeCommands } from '#lib/server/control.ts';
import { scheduleForCollector } from '#lib/server/schedule.ts';
import { safeEqual } from '#lib/server/auth.ts';
import { serverConfig } from '#lib/server/config.ts';
import { getDb } from '#lib/server/db.ts';
import { markDirty } from '#lib/server/rollup.ts';

/**
 * Collector → web. Bearer-token authenticated, idempotent (INSERT OR IGNORE on ts),
 * all-or-nothing per batch. Also records the collector's health for the Live page, records
 * control outcomes, and returns any queued grid-charge commands in the response.
 */
export const POST: RequestHandler = async ({ request }) => {
  const token = serverConfig.ingestToken;
  if (!token) error(503, 'INGEST_TOKEN is not configured on the server');
  const auth = request.headers.get('authorization') ?? '';
  if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7), token)) error(401, 'bad token');

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    error(400, 'invalid JSON');
  }
  const b = body as { collector?: Record<string, unknown>; readings?: unknown; controlEvents?: unknown };
  if (!b || typeof b !== 'object' || !Array.isArray(b.readings) || typeof b.collector !== 'object' || !b.collector) {
    error(400, 'expected { collector, readings[] }');
  }
  if (b.readings.length > INGEST_MAX_ROWS) error(413, `at most ${INGEST_MAX_ROWS} readings per request`);

  const rows: Reading[] = [];
  for (const [i, r] of b.readings.entries()) {
    const v = validateReading(r);
    if (typeof v === 'string') error(400, `reading ${i}: ${v}`);
    rows.push(v);
  }

  const events = parseEvents(b.controlEvents);
  if (typeof events === 'string') error(400, events);

  const c = b.collector;
  const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, 500) : null);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  const db = getDb();
  const insert = db.prepare(INSERT_READING_SQL);
  const setState = db.prepare(
    'INSERT INTO collector_state (key, value, ts) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts',
  );
  const now = Date.now();
  let inserted = 0;
  let commands: ControlCommand[] = [];
  let schedule: ScheduleItem[] = [];
  db.transaction(() => {
    let oldest = Infinity;
    for (const r of rows) {
      if (insert.run(r).changes) {
        inserted++;
        oldest = Math.min(oldest, r.ts);
      }
    }
    if (inserted) markDirty(db, oldest); // summaries from here on need rebuilding
    setState.run('last_ingest', String(now), now);
    setState.run('connection', str(c.connection) ?? 'unknown', now);
    if (num(c.lastSuccess) !== null) setState.run('last_success', String(num(c.lastSuccess)), now);
    if (str(c.lastError) !== null) setState.run('last_error', str(c.lastError)!, num(c.lastErrorAt) ?? now);
    setState.run('backlog', String(num(c.backlog) ?? 0), now);
    recordCollectorControl(db, c.writesEnabled, c.control, now);
    recordEvents(db, events, now);
    // Commands only go to a collector that says it will carry them out.
    if (c.writesEnabled === true) commands = takeCommands(db, now);
    schedule = scheduleForCollector(db, now);
  })();

  // The schedule always goes back: the collector keeps its own copy and runs it even when offline.
  const res: IngestResponse = { ok: true, received: rows.length, inserted, schedule };
  if (commands.length) res.commands = commands;
  return json(res);
};
