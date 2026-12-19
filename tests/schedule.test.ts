import Database from 'better-sqlite3';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../collector/db.ts';
import { londonHHMM, londonTime } from '../src/lib/london.ts';
import { planEvent } from '../src/lib/schedule.ts';
import { recentLog, recordEvents } from '../src/lib/server/control.ts';
import { addEvent, cancelEvent, listSchedule, scheduleForCollector } from '../src/lib/server/schedule.ts';

const MIN = 60_000;
// Friday 19 Dec 2026, 10:00 UK (GMT)
const NOW = londonTime('2026-12-19', '10:00');
const hm = (ms: number) => londonHHMM(ms);

describe('londonTime', () => {
  it('handles GMT, BST and clock-change days', () => {
    expect(londonTime('2026-12-19', '10:00')).toBe(Date.UTC(2026, 11, 19, 10));
    expect(londonTime('2026-07-01', '10:00')).toBe(Date.UTC(2026, 6, 1, 9));
    expect(londonTime('2026-03-29', '13:00')).toBe(Date.UTC(2026, 2, 29, 12)); // after clocks go forward
    expect(londonTime('2026-10-25', '13:00')).toBe(Date.UTC(2026, 9, 25, 13)); // after clocks go back
  });
});

describe('planEvent', () => {
  it('free hour: from 1 minute in to 1 minute before the end', () => {
    const p = planEvent('free', '2026-12-20', '13:00', 60, NOW);
    expect(p.ok && [hm(p.chargeStart), hm(p.chargeEnd), p.note]).toEqual(['13:01', '13:59', null]);
  });

  it('low-use hour: charges in the 2½ hours before, finishing 1 minute before', () => {
    const p = planEvent('low', '2026-12-20', '17:00', 60, NOW);
    expect(p.ok && [hm(p.chargeStart), hm(p.chargeEnd), p.note]).toEqual(['14:30', '16:59', null]);
  });

  it('two-hour free event', () => {
    const p = planEvent('free', '2026-12-20', '13:00', 120, NOW);
    expect(p.ok && hm(p.chargeEnd)).toBe('14:59');
  });

  it('starts straight away if added late, and says the battery may not be full', () => {
    const p = planEvent('low', '2026-12-19', '11:00', 60, NOW); // only an hour to go
    expect(p.ok && hm(p.chargeStart)).toBe('10:01');
    expect(p.ok && p.note).toMatch(/starts straight away.*may not be full/);
  });

  it('a free event already under way charges for what is left', () => {
    const p = planEvent('free', '2026-12-19', '09:30', 60, NOW);
    expect(p.ok && [hm(p.chargeStart), hm(p.chargeEnd)]).toEqual(['10:01', '10:29']);
  });

  it('never crosses midnight', () => {
    const low = planEvent('low', '2026-12-20', '01:00', 60, NOW);
    expect(low.ok && [hm(low.chargeStart), hm(low.chargeEnd)]).toEqual(['00:00', '00:59']);
    expect(low.ok && low.note).toMatch(/midnight.*may not be full/);
    const free = planEvent('free', '2026-12-20', '23:30', 60, NOW);
    expect(free.ok && hm(free.chargeEnd)).toBe('23:59');
  });

  it('rejects the past, nonsense and too-far-ahead', () => {
    expect(planEvent('free', '2026-12-19', '08:00', 60, NOW)).toMatchObject({ ok: false, error: expect.stringContaining('passed') });
    expect(planEvent('low', '2026-12-19', '10:02', 60, NOW).ok).toBe(false);
    expect(planEvent('free', '2026-12-20', '13:00', 10, NOW).ok).toBe(false);
    expect(planEvent('free', '2026-12-20', '13:00', 300, NOW).ok).toBe(false);
    expect(planEvent('free', '2026-12-20', '13:00', 45, NOW).ok).toBe(true); // Octopus events can be any length
    expect(planEvent('free', 'tomorrow', '13:00', 60, NOW).ok).toBe(false);
    expect(planEvent('nap' as never, '2026-12-20', '13:00', 60, NOW).ok).toBe(false);
    expect(planEvent('free', '2027-03-01', '13:00', 60, NOW).ok).toBe(false);
  });
});

describe('schedule store', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    migrate(db, join(import.meta.dirname, '..', 'migrations'));
  });

  it('adds, lists and hands events to the collector', () => {
    expect(addEvent(db, { kind: 'free', day: '2026-12-20', time: '13:00', minutes: 60 }, NOW)).toEqual({ ok: true, id: 1 });
    const items = scheduleForCollector(db, NOW);
    expect(items).toEqual([{ id: 1, kind: 'free', chargeStart: londonTime('2026-12-20', '13:01'), chargeEnd: londonTime('2026-12-20', '13:59') }]);
    expect(listSchedule(db, NOW).upcoming[0]).toMatchObject({ status: 'scheduled', kind: 'free' });
    expect(recentLog(db)[0]).toMatchObject({ action: 'schedule_add', message: expect.stringContaining('charge 13:01–13:59') });
  });

  it('refuses overlapping charges', () => {
    addEvent(db, { kind: 'low', day: '2026-12-20', time: '17:00', minutes: 60 }, NOW); // charges 14:30-16:59
    expect(addEvent(db, { kind: 'free', day: '2026-12-20', time: '16:00', minutes: 60 }, NOW)).toMatchObject({ ok: false, error: expect.stringContaining('overlaps') });
  });

  it('removing an event takes it off the collector’s list', () => {
    addEvent(db, { kind: 'free', day: '2026-12-20', time: '13:00', minutes: 60 }, NOW);
    expect(cancelEvent(db, 1, NOW).ok).toBe(true);
    expect(scheduleForCollector(db, NOW)).toEqual([]);
    expect(listSchedule(db, NOW).past[0]).toMatchObject({ status: 'cancelled' });
    expect(cancelEvent(db, 1, NOW).ok).toBe(false);
  });

  it('follows the collector’s reports', () => {
    addEvent(db, { kind: 'free', day: '2026-12-20', time: '13:00', minutes: 60 }, NOW);
    const at = londonTime('2026-12-20', '12:56');
    recordEvents(db, [{ commandId: null, scheduleId: 1, at, action: 'schedule_start', ok: true, message: 'free hour charge set for 13:01–13:59, window 3' }], at);
    expect(listSchedule(db, at).upcoming[0]).toMatchObject({ status: 'charging' });
    const end = londonTime('2026-12-20', '13:59');
    recordEvents(db, [{ commandId: null, scheduleId: 1, at: end, action: 'schedule_end', ok: true, message: 'time window ended' }], end);
    expect(listSchedule(db, end).past[0]).toMatchObject({ status: 'done' });
    expect(scheduleForCollector(db, end)).toEqual([]);
    expect(recentLog(db)[0]).toMatchObject({ source: 'collector', action: 'schedule_end' });
  });

  it('a failure keeps the event scheduled (the collector keeps trying) and shows why', () => {
    addEvent(db, { kind: 'free', day: '2026-12-20', time: '13:00', minutes: 60 }, NOW);
    recordEvents(db, [{ commandId: null, scheduleId: 1, at: NOW, action: 'schedule_fail', ok: false, message: 'all three AC charge windows are in use (will keep trying)' }], NOW);
    expect(listSchedule(db, NOW).upcoming[0]).toMatchObject({ status: 'scheduled', message: expect.stringContaining('in use') });
    expect(scheduleForCollector(db, NOW)).toHaveLength(1);
  });

  it('marks an event missed if the collector never reported in', () => {
    addEvent(db, { kind: 'free', day: '2026-12-20', time: '13:00', minutes: 60 }, NOW);
    expect(listSchedule(db, londonTime('2026-12-20', '14:30')).past[0]).toMatchObject({ status: 'missed' });
  });

  it('a late "missed" report from the collector wins over the website’s guess', () => {
    addEvent(db, { kind: 'free', day: '2026-12-20', time: '13:00', minutes: 60 }, NOW);
    const later = londonTime('2026-12-20', '15:00');
    recordEvents(db, [{ commandId: null, scheduleId: 1, at: later, action: 'schedule_missed', ok: false, message: 'control was switched off on the collector' }], later);
    expect(listSchedule(db, later).past[0]).toMatchObject({ status: 'missed', message: 'control was switched off on the collector' });
  });
});
