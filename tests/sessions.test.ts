import Database from 'better-sqlite3';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../collector/db.ts';
import { londonTime } from '../src/lib/london.ts';
import { estimateSlot, happyHours, usageProfile, type UsageProfile } from '../src/lib/server/happy-hours.ts';
import { handleNewEvents } from '../src/lib/server/octoplus-auto.ts';
import { ALERT_AFTER, healthProblems, updateHealth } from '../src/lib/server/octopus-health.ts';
import { applySessions, parseSessions, type SessionsState } from '../src/lib/server/octopus-sessions.ts';
import { getState } from '../src/lib/server/octopus.ts';

const NOW = londonTime('2026-12-18', '12:00'); // a Thursday
const HOUR = 3_600_000;
const t = (day: string, time: string) => new Date(londonTime(day, time)).toISOString();

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  migrate(db, join(import.meta.dirname, '..', 'migrations'));
});

type Ev = { id: number; type: string; day: string; time: string; tokenCost?: number | null; capacity?: string | null };
/** A savingSessions response like the live one (made-up events). */
function response(events: Ev[], joined: number[], tokenBalance: unknown = 9) {
  const node = (e: Ev) => ({
    id: e.id,
    code: `EVENT_${e.id}`,
    startAt: t(e.day, e.time),
    endAt: new Date(londonTime(e.day, e.time) + HOUR).toISOString(),
    eventType: e.type,
    capacityStatus: e.capacity ?? null,
    tokenCost: e.tokenCost ?? (e.type === 'WEEKEND_HAPPY_HOUR' ? 2 : null),
    rewardPerKwhInOctoPoints: 0,
    targetRegion: [],
  });
  return {
    savingSessions: {
      events: events.map(node),
      account: {
        hasJoinedCampaign: true,
        tokenBalance,
        signedUpMeterPoint: { regionId: 3 },
        joinedEvents: events.filter((e) => joined.includes(e.id)).map((e) => ({ eventId: e.id, startAt: node(e).startAt, endAt: node(e).endAt, eventType: e.type })),
      },
    },
  };
}
const HH1: Ev = { id: 1, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-20', time: '09:00' };
const HH2: Ev = { id: 2, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-20', time: '10:00' };
const SS: Ev = { id: 3, type: 'TURN_DOWN', day: '2026-12-22', time: '17:00' };
const sched = () => db.prepare('SELECT kind, status, charge_start, charge_end FROM schedule ORDER BY id').all() as { kind: string; status: string; charge_start: number; charge_end: number }[];

describe('parsing (the API is undocumented, so check everything)', () => {
  it('reads the live shape', () => {
    const p = parseSessions(response([HH1, SS], [1], '9'));
    expect(p).toMatchObject({ joinedCampaign: true, tokenBalance: 9, region: '3' });
    expect(p.events.map((e) => [e.id, e.type, e.tokenCost])).toEqual([
      ['1', 'WEEKEND_HAPPY_HOUR', 2],
      ['3', 'TURN_DOWN', null],
    ]);
    expect(p.joined).toEqual([{ id: '1', type: 'WEEKEND_HAPPY_HOUR', startAt: londonTime('2026-12-20', '09:00'), endAt: londonTime('2026-12-20', '10:00') }]);
  });

  it('says exactly what changed when the shape does', () => {
    const r = response([HH1], [1]);
    expect(() => parseSessions({})).toThrow('Octopus Saving Sessions response changed (savingSessions missing)');
    expect(() => parseSessions({ savingSessions: { ...r.savingSessions, events: null } })).toThrow('(events is not a list)');
    const bad = structuredClone(r);
    (bad.savingSessions.account.joinedEvents[0] as { startAt: unknown }).startAt = 'soon';
    expect(() => parseSessions(bad)).toThrow('(joined startAt is not a date)');
    expect(() => parseSessions(response([HH1], [1], 'lots'))).toThrow('(tokenBalance is not a whole number)');
  });
});

describe('bookings → schedule', () => {
  it('schedules booked Happy Hours (free) and joined Saving Sessions (charge before)', () => {
    applySessions(db, parseSessions(response([HH1, HH2, SS], [1, 3])), NOW);
    const h = handleNewEvents(db, NOW);
    expect(h.map((x) => [x.name, x.result, x.message])).toEqual([
      ['Happy Hour', 'scheduled', 'charging 09:01–09:59'],
      ['Saving Session', 'scheduled', 'charging 14:30–16:59'],
    ]);
    expect(sched().map((s) => s.kind)).toEqual(['free', 'low']);
    const st = getState<SessionsState>(db, 'sessions')!.value;
    expect(st.slots.map((s) => s.id)).toEqual(['2']); // booked one isn't offered again
    expect(st.tokenBalance).toBe(9);
  });

  it('takes the charge off when a booking is cancelled in the Octopus app, and back on if rebooked', () => {
    applySessions(db, parseSessions(response([HH1], [1])), NOW);
    handleNewEvents(db, NOW);
    const r = applySessions(db, parseSessions(response([HH1], [])), NOW + HOUR);
    expect(r.changes).toEqual([expect.objectContaining({ kind: 'cancelled', code: 'ss-1', name: 'Happy Hour' })]);
    expect(sched().map((s) => s.status)).toEqual(['cancelled']);
    expect(handleNewEvents(db, NOW + HOUR)).toEqual([]);

    applySessions(db, parseSessions(response([HH1], [1])), NOW + 2 * HOUR);
    expect(handleNewEvents(db, NOW + 2 * HOUR).map((x) => x.result)).toEqual(['scheduled']);
    expect(sched().map((s) => s.status)).toEqual(['cancelled', 'scheduled']);
  });

  it('follows a booking whose time changes', () => {
    applySessions(db, parseSessions(response([HH1], [1])), NOW);
    handleNewEvents(db, NOW);
    const r = applySessions(db, parseSessions(response([{ ...HH1, time: '11:00' }], [1])), NOW + HOUR);
    expect(r.changes.map((c) => c.kind)).toEqual(['moved']);
    handleNewEvents(db, NOW + HOUR);
    expect(sched().map((s) => [s.status, s.charge_start])).toEqual([
      ['cancelled', londonTime('2026-12-20', '09:01')],
      ['scheduled', londonTime('2026-12-20', '11:01')],
    ]);
  });

  it('notes event types it doesn’t know, without scheduling them', () => {
    applySessions(db, parseSessions(response([{ id: 9, type: 'MYSTERY_HOUR', day: '2026-12-20', time: '09:00' }], [9])), NOW);
    expect(getState<SessionsState>(db, 'sessions')!.value.unknownTypes).toEqual(['MYSTERY_HOUR']);
    expect(handleNewEvents(db, NOW)).toEqual([]);
  });
});

describe('staying in step with Octopus', () => {
  it('alerts once after two hours of failures, and again on recovery', () => {
    expect(updateHealth(db, { sessions: null, events: null }, NOW)).toEqual([]);
    expect(updateHealth(db, { sessions: 'Octopus Saving Sessions response changed (x)' }, NOW + HOUR)).toEqual([]);
    expect(healthProblems(db)).toEqual([expect.objectContaining({ part: 'sessions', since: NOW + HOUR, okAt: NOW })]);
    const a = updateHealth(db, { sessions: 'still broken' }, NOW + HOUR + ALERT_AFTER);
    expect(a).toEqual([expect.objectContaining({ title: 'Out of step with Octopus', body: expect.stringContaining('Happy Hours, Power Ups and Saving Sessions since 13:00: still broken') })]);
    expect(updateHealth(db, { sessions: 'still broken' }, NOW + 4 * HOUR)).toEqual([]);
    expect(updateHealth(db, { sessions: null }, NOW + 5 * HOUR)).toEqual([expect.objectContaining({ title: 'Octopus sync is working again' })]);
    expect(healthProblems(db)).toEqual([]);
  });

  it('a short blip passes quietly', () => {
    updateHealth(db, { events: 'timeout' }, NOW);
    expect(updateHealth(db, { events: null }, NOW + HOUR)).toEqual([]);
  });
});

describe('suggesting Happy Hours', () => {
  /** Two weekend days of hourly history: battery low in the morning, full by afternoon; 0.5 kWh/h use. */
  function history() {
    const ins = db.prepare('INSERT INTO readings_1h (ts, samples, p_load, p_pv, soc) VALUES (?, 360, ?, ?, ?)');
    for (const day of ['2026-12-12', '2026-12-13'])
      for (let h = 0; h < 24; h++) ins.run(londonTime(day, `${String(h).padStart(2, '0')}:00`), 500, h >= 11 && h < 14 ? 300 : 0, h < 12 ? 20 : 95);
  }

  it('builds the usual-use profile from weekend history', () => {
    history();
    const p = usageProfile(db, NOW);
    expect(p).toMatchObject({ source: 'inverter', days: 2, weekendOnly: true });
    expect(p.hours[9]).toEqual({ loadKwh: 0.5, pvKwh: 0, soc: 20 });
    expect(p.hours[12]!.soc).toBe(95);
  });

  it('scores a slot as house use plus battery room, less solar; a second hour straight after gets less', () => {
    const p: UsageProfile = { source: 'inverter', days: 2, weekendOnly: true, hours: Array.from({ length: 24 }, () => ({ loadKwh: 0.5, pvKwh: 0, soc: 20 })) };
    const s9 = { startAt: londonTime('2026-12-20', '09:00'), endAt: londonTime('2026-12-20', '10:00') };
    const e = estimateSlot(s9, p, null, 6.4);
    expect(e.chargeKwh).toBeCloseTo(3.4 * (58 / 60)); // room 5.1 kWh, limited by charge rate
    expect(e.freeKwh).toBeCloseTo(0.5 + 3.4 * (58 / 60));
    const s10 = { startAt: s9.endAt, endAt: s9.endAt + HOUR };
    expect(estimateSlot(s10, p, s9.endAt, 6.4).chargeKwh).toBe(0); // battery just filled
  });

  it('suggests the best slots the tokens cover, two a day at most', () => {
    history();
    const slots = [
      { id: 10, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-20', time: '09:00' },
      { id: 11, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-20', time: '12:00' },
      { id: 12, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-20', time: '13:00' },
      { id: 13, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-21', time: '09:00', capacity: 'FULL' },
      { id: 14, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-21', time: '10:00' },
    ];
    applySessions(db, parseSessions(response(slots, [], 6)), NOW);
    const v = happyHours(db, NOW)!;
    const pick = Object.fromEntries(v.slots.map((s) => [s.id, s.suggested]));
    // 3 hours of tokens: both morning slots (battery low), plus the best of Saturday's afternoon.
    expect(pick).toEqual({ '10': true, '11': true, '12': false, '13': false, '14': true });
    expect(v.slots.find((s) => s.id === '13')!.full).toBe(true);
    expect(v.slots.find((s) => s.id === '10')!.freeKwh).toBeGreaterThan(v.slots.find((s) => s.id === '12')!.freeKwh);
  });

  it('never counts a full battery charge twice for back-to-back hours', () => {
    history();
    const slots = [
      { id: 20, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-20', time: '10:00' },
      { id: 21, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-20', time: '09:00' },
    ];
    applySessions(db, parseSessions(response(slots, [], 4)), NOW);
    const v = happyHours(db, NOW)!;
    const by = Object.fromEntries(v.slots.map((s) => [s.id, s]));
    expect(by['21']!.chargeKwh).toBeCloseTo(3.4 * (58 / 60));
    expect(by['20']!.chargeKwh).toBe(0); // starts the moment the battery was filled
    expect(by['20']!.freeKwh).toBeCloseTo(0.5); // just the house's own use
    expect(by['20']!.suggested).toBe(true); // still worth it: the house's own use is free
  });
});

// ---- actions: joining Saving Sessions, booking and cancelling Happy Hours ----

import { remindSessions, eventMessage } from '../src/lib/server/octoplus-auto.ts';
import { autoJoin, bookHappyHours, cancelHappyHour, joinable, syncSessions } from '../src/lib/server/octopus-sessions.ts';
import type { OctopusAccount, OctopusClient } from '../src/lib/server/octopus.ts';

const ACCT = { number: 'A-TEST0001', points: [] } as OctopusAccount;

/** A fake Octopus backend: serves sessions, records mutations, can be told to fail. */
function fakeOctopus(events: Ev[], joinedIds: number[], opts: { failJoin?: boolean; tokens?: number } = {}) {
  const joined = new Set(joinedIds);
  const calls: { m: string; code: string }[] = [];
  const client = {
    async gql(q: string, v: { c?: string }) {
      const m = /joinSavingSessionsEvent|bookSavingSessionsWeekendHappyHourEvent|cancelSavingSessionsWeekendHappyHourBooking/.exec(q)?.[0];
      if (!m) return response(events, [...joined], opts.tokens ?? 9);
      calls.push({ m, code: v.c! });
      const id = Number(v.c!.replace('EVENT_', ''));
      if (m === 'joinSavingSessionsEvent') {
        if (opts.failJoin) throw new Error('Octopus GraphQL: Event is not joinable');
        joined.add(id);
      }
      if (m === 'bookSavingSessionsWeekendHappyHourEvent') joined.add(id);
      if (m === 'cancelSavingSessionsWeekendHappyHourBooking') joined.delete(id);
      return {};
    },
  } as unknown as OctopusClient;
  return { client, calls };
}

describe('Saving Sessions: joined automatically', () => {
  const today = (id: number, time: string): Ev => ({ id, type: 'TURN_DOWN', day: '2026-12-18', time });

  it('only joins sessions for this region that are still ahead', () => {
    const r = response([today(1, '17:00'), today(2, '18:00'), today(3, '12:05')], []);
    r.savingSessions.events[0]!.targetRegion = [{ regionId: 3 }] as never;
    r.savingSessions.events[1]!.targetRegion = [{ regionId: 7 }] as never;
    expect(joinable(parseSessions(r), NOW).map((e) => e.id)).toEqual(['1']); // 2: other region; 3: too soon
  });

  it('joins a new session, charges before it, and says to use less', async () => {
    const { client, calls } = fakeOctopus([today(5, '17:00')], []);
    const r = await syncSessions(db, client, ACCT, NOW);
    expect(r.autoJoined).toEqual(['5']);
    expect(calls).toEqual([{ m: 'joinSavingSessionsEvent', code: 'EVENT_5' }]);
    const h = handleNewEvents(db, NOW);
    expect(h).toEqual([expect.objectContaining({ name: 'Saving Session', result: 'scheduled', message: 'charging 14:30–16:59', autoJoined: true })]);
    expect(sched().map((s) => s.kind)).toEqual(['low']);
    expect(eventMessage(h[0]!, true)).toEqual({
      title: 'Saving Session: Fri 18 Dec, 17:00–18:00',
      body: 'Joined automatically. Use as little power as you can 17:00–18:00. Battery charging 14:30–16:59 so the house can run on it.',
      url: '/schedule',
      tag: 'event-ss-5',
    });
  });

  it('short notice: the charge starts straight away', async () => {
    const { client } = fakeOctopus([today(6, '13:00')], []);
    await syncSessions(db, client, ACCT, NOW);
    expect(handleNewEvents(db, NOW)[0]).toMatchObject({ result: 'scheduled', message: expect.stringContaining('starts straight away') });
  });

  it('a failed join is tried three times, 30 minutes apart, and reported once', async () => {
    const { client, calls } = fakeOctopus([today(7, '20:00')], [], { failJoin: true });
    const p = () => parseSessions(response([today(7, '20:00')], []));
    const first = await autoJoin(db, client, ACCT, p(), NOW);
    expect(first.failed).toEqual([expect.objectContaining({ id: '7', first: true, error: 'Octopus GraphQL: Event is not joinable' })]);
    expect((await autoJoin(db, client, ACCT, p(), NOW + 10 * 60_000)).failed).toEqual([]); // too soon to retry
    expect((await autoJoin(db, client, ACCT, p(), NOW + 31 * 60_000)).failed[0]!.first).toBe(false);
    await autoJoin(db, client, ACCT, p(), NOW + 62 * 60_000);
    await autoJoin(db, client, ACCT, p(), NOW + 93 * 60_000);
    expect(calls).toHaveLength(3);
  });

  it('reminds once, 15 minutes before, with the battery level', async () => {
    const { client } = fakeOctopus([today(8, '17:00')], [8]);
    await syncSessions(db, client, ACCT, NOW);
    const start = londonTime('2026-12-18', '17:00');
    expect(await remindSessions(db, start - 20 * 60_000)).toBe(0);
    expect(await remindSessions(db, start - 14 * 60_000)).toBe(1);
    expect(await remindSessions(db, start - 10 * 60_000)).toBe(0);
  });
});

describe('Happy Hours: booked from the selector', () => {
  const slots: Ev[] = [
    { id: 30, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-20', time: '09:00' },
    { id: 31, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-20', time: '10:00' },
    { id: 32, type: 'WEEKEND_HAPPY_HOUR', day: '2026-12-20', time: '13:00' },
  ];

  it('books the chosen slots; the charge follows', async () => {
    const { client, calls } = fakeOctopus(slots, []);
    await syncSessions(db, client, ACCT, NOW);
    expect(await bookHappyHours(db, client, ACCT, ['30', '32'], NOW)).toEqual({ booked: ['30', '32'], failed: [] });
    expect(calls.map((c) => c.code)).toEqual(['EVENT_30', 'EVENT_32']);
    await syncSessions(db, client, ACCT, NOW);
    expect(handleNewEvents(db, NOW).map((h) => [h.name, h.result])).toEqual([
      ['Happy Hour', 'scheduled'],
      ['Happy Hour', 'scheduled'],
    ]);
  });

  it('refuses more than two a day, more than the tokens, or a slot that has gone', async () => {
    const { client, calls } = fakeOctopus(slots, [], { tokens: 4 });
    await syncSessions(db, client, ACCT, NOW);
    expect(await bookHappyHours(db, client, ACCT, ['30', '31', '32'], NOW)).toEqual({ error: 'That needs 6 tokens; you have 4.' });
    const rich = fakeOctopus(slots, [30, 31]);
    await syncSessions(db, rich.client, ACCT, NOW);
    expect(await bookHappyHours(db, rich.client, ACCT, ['32'], NOW)).toEqual({ error: 'Octopus allows at most 2 Happy Hours a day.' });
    expect(await bookHappyHours(db, rich.client, ACCT, ['99'], NOW)).toMatchObject({ error: expect.stringContaining('no longer open') });
    expect(calls).toEqual([]);
  });

  it('cancels a booking with Octopus’s event code, and the charge comes off', async () => {
    const { client, calls } = fakeOctopus(slots, [30]);
    await syncSessions(db, client, ACCT, NOW);
    handleNewEvents(db, NOW);
    expect(await cancelHappyHour(db, client, ACCT, 'ss-30', NOW)).toEqual({ ok: true });
    expect(calls).toEqual([{ m: 'cancelSavingSessionsWeekendHappyHourBooking', code: 'EVENT_30' }]);
    const r = await syncSessions(db, client, ACCT, NOW);
    expect(r.changes.map((c) => c.kind)).toEqual(['cancelled']);
    expect(sched().map((s) => s.status)).toEqual(['cancelled']);
  });
});

