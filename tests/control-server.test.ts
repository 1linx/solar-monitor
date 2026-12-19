import Database from 'better-sqlite3';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../collector/db.ts';
import {
  parseEvents,
  recentLog,
  recordCollectorControl,
  recordEvents,
  requestCommand,
  sweep,
  takeCommands,
} from '../src/lib/server/control.ts';

let db: Database.Database;
const NOW = Date.UTC(2026, 5, 10, 13, 30);
const setState = (k: string, v: string, ts = NOW) =>
  db.prepare('INSERT INTO collector_state (key, value, ts) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts').run(k, v, ts);
const start = { action: 'charge_start' as const, minutes: 120, targetSoc: 100 };

beforeEach(() => {
  db = new Database(':memory:');
  migrate(db, join(import.meta.dirname, '..', 'migrations'));
  setState('writes_enabled', 'true');
  setState('last_ingest', String(NOW - 5_000));
});

describe('requestCommand', () => {
  it('queues a valid start', () => {
    expect(requestCommand(db, start, '1.2.3.4', NOW)).toEqual({ ok: true, id: 1 });
    expect(recentLog(db)[0]).toMatchObject({ action: 'charge_start', status: 'pending', source: 'app', params: { minutes: 120, targetSoc: 100 } });
  });

  it('refuses when the collector has control switched off', () => {
    setState('writes_enabled', 'false');
    expect(requestCommand(db, start, null, NOW)).toMatchObject({ ok: false, error: expect.stringContaining('ENABLE_WRITES') });
  });

  it('refuses when the collector has gone quiet', () => {
    setState('last_ingest', String(NOW - 5 * 60_000));
    expect(requestCommand(db, start, null, NOW).ok).toBe(false);
  });

  it('allows one command at a time', () => {
    requestCommand(db, start, null, NOW);
    expect(requestCommand(db, { action: 'charge_stop' }, null, NOW)).toMatchObject({ ok: false, error: expect.stringContaining('in progress') });
  });

  it('validates duration and target', () => {
    expect(requestCommand(db, { ...start, minutes: 5 }, null, NOW).ok).toBe(false);
    expect(requestCommand(db, { ...start, minutes: 9999 }, null, NOW).ok).toBe(false);
    expect(requestCommand(db, { ...start, targetSoc: 10 }, null, NOW).ok).toBe(false);
    expect(requestCommand(db, { ...start, targetSoc: Number.NaN }, null, NOW).ok).toBe(false);
    expect(requestCommand(db, { action: 'nuke' } as never, null, NOW).ok).toBe(false);
  });
});

describe('delivery and outcomes', () => {
  it('hands a command over once', () => {
    requestCommand(db, start, null, NOW);
    expect(takeCommands(db, NOW + 1000)).toEqual([{ id: 1, action: 'charge_start', minutes: 120, targetSoc: 100, createdAt: NOW }]);
    expect(takeCommands(db, NOW + 2000)).toEqual([]);
    expect(recentLog(db)[0]!.status).toBe('sent');
  });

  it('expires a command nobody collected, so it can never fire late', () => {
    requestCommand(db, start, null, NOW);
    expect(takeCommands(db, NOW + 121_000)).toEqual([]);
    expect(recentLog(db)[0]).toMatchObject({ status: 'expired' });
  });

  it('records the result against the command', () => {
    requestCommand(db, start, null, NOW);
    takeCommands(db, NOW);
    recordEvents(db, [{ commandId: 1, at: NOW + 3000, action: 'charge_start', ok: true, message: 'charging from grid 14:30–16:30 to 100%' }], NOW + 4000);
    expect(recentLog(db)).toHaveLength(1);
    expect(recentLog(db)[0]).toMatchObject({ status: 'done', finishedAt: NOW + 3000, message: 'charging from grid 14:30–16:30 to 100%' });
  });

  it('marks a sent command failed if no result comes back, but accepts a late result', () => {
    requestCommand(db, start, null, NOW);
    takeCommands(db, NOW);
    sweep(db, NOW + 6 * 60_000);
    expect(recentLog(db)[0]!.status).toBe('failed');
    recordEvents(db, [{ commandId: 1, at: NOW + 7 * 60_000, action: 'charge_start', ok: true, message: 'ok' }], NOW + 7 * 60_000);
    expect(recentLog(db)[0]!.status).toBe('done');
  });

  it('adds automatic stops to the record', () => {
    recordEvents(db, [{ commandId: 4, at: NOW, action: 'auto_stop', ok: true, message: 'battery reached 100%' }], NOW);
    expect(recentLog(db)[0]).toMatchObject({ source: 'collector', action: 'auto_stop', status: 'done', params: { commandId: 4 } });
  });

  it('stores whether writes are enabled and the reported settings', () => {
    recordCollectorControl(db, false, { settings: null, active: null }, NOW);
    expect(db.prepare("SELECT value FROM collector_state WHERE key = 'writes_enabled'").pluck().get()).toBe('false');
    recordCollectorControl(db, true, { huge: 'x'.repeat(10_000) }, NOW);
    expect(db.prepare("SELECT value FROM collector_state WHERE key = 'control'").pluck().get()).toBe('{"settings":null,"active":null}');
  });
});

describe('parseEvents', () => {
  it('accepts well-formed events and trims messages', () => {
    const r = parseEvents([{ commandId: null, at: NOW, action: 'auto_stop', ok: true, message: 'x'.repeat(600) }]);
    expect(Array.isArray(r) && r[0]!.message.length).toBe(500);
  });
  it.each([
    [{ commandId: 'a', at: NOW, action: 'charge_start', ok: true, message: '' }],
    [{ commandId: 1, at: NOW, action: 'format_disk', ok: true, message: '' }],
    [{ commandId: 1, at: 'now', action: 'charge_stop', ok: true, message: '' }],
    'nope',
  ])('rejects %j', (bad) => {
    expect(typeof parseEvents(Array.isArray(bad) ? bad : bad === 'nope' ? 'nope' : [bad])).toBe('string');
  });
});
