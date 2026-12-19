import Database from 'better-sqlite3';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../collector/db.ts';
import { londonMidnight } from '../src/lib/london.ts';
import { OctopusClient, getState, priceHalfhours, productCode, rateAt, syncOctopus, type OctopusAccount } from '../src/lib/server/octopus.ts';
import { eventToSchedule } from '../src/lib/server/octoplus-auto.ts';
import { dailyMoney, latestFullDay, octopusView } from '../src/lib/server/octopus-view.ts';

const HOUR = 3_600_000;
const HH = 30 * 60_000;
// Made-up identifiers: tests never talk to Octopus.
const ACCOUNT = 'A-TEST0001';
const MPAN_IN = '1000000000001';
const MPAN_OUT = '1000000000002';
const IMPORT_OLD = 'E-1R-OLD-FIX-12M-25-01-01-N';
const IMPORT_NEW = 'E-1R-NEW-FIX-12M-26-01-01-N';
const EXPORT = 'E-1R-OUTGOING-VAR-24-10-26-N';
const SWITCH = Date.UTC(2026, 0, 10); // import tariff changes at midnight 10 Jan (GMT)

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  migrate(db, join(import.meta.dirname, '..', 'migrations'));
});

const iso = (t: number) => new Date(t).toISOString();
const account = (): OctopusAccount => ({
  number: ACCOUNT,
  points: [
    {
      direction: 'import',
      mpan: MPAN_IN,
      serial: 'S1',
      agreements: [
        { tariff_code: IMPORT_OLD, valid_from: iso(Date.UTC(2025, 0, 1)), valid_to: iso(SWITCH) },
        { tariff_code: IMPORT_NEW, valid_from: iso(SWITCH), valid_to: null },
      ],
    },
    { direction: 'export', mpan: MPAN_OUT, serial: 'S2', agreements: [{ tariff_code: EXPORT, valid_from: iso(Date.UTC(2024, 9, 26)), valid_to: null }] },
  ],
});

function rates() {
  const ins = db.prepare('INSERT INTO octopus_rates (direction, tariff_code, kind, valid_from, valid_to, pence) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('import', IMPORT_OLD, 'unit', Date.UTC(2025, 0, 1), null, 20);
  ins.run('import', IMPORT_OLD, 'standing', Date.UTC(2025, 0, 1), null, 50);
  ins.run('import', IMPORT_NEW, 'unit', Date.UTC(2026, 0, 1), null, 30);
  ins.run('import', IMPORT_NEW, 'standing', Date.UTC(2026, 0, 1), null, 60);
  ins.run('export', EXPORT, 'unit', Date.UTC(2024, 9, 26), Date.UTC(2026, 0, 9, 12), 15);
  ins.run('export', EXPORT, 'unit', Date.UTC(2026, 0, 9, 12), null, 12);
}

/** A whole London day of half-hours, `kwh` each. */
function fillDay(day: string, dir: 'import' | 'export', kwh: number) {
  const ins = db.prepare('INSERT INTO octopus_halfhours (direction, ts, kwh) VALUES (?, ?, ?)');
  const start = londonMidnight(day);
  for (let i = 0; i < 48; i++) ins.run(dir, start + i * HH, kwh);
}

describe('productCode', () => {
  it('strips the register and region parts', () => {
    expect(productCode('E-1R-OE-FIX-18M-26-09-11-N')).toBe('OE-FIX-18M-26-09-11');
    expect(productCode('E-1R-OUTGOING-VAR-24-10-26-N')).toBe('OUTGOING-VAR-24-10-26');
    expect(productCode('E-2R-GO-VAR-22-10-14-A')).toBe('GO-VAR-22-10-14');
  });
});

describe('pricing', () => {
  it('uses the tariff and the rate in force at each half-hour', () => {
    rates();
    const acct = account();
    expect(rateAt(db, acct, 'import', 'unit', SWITCH - 1)).toBe(20);
    expect(rateAt(db, acct, 'import', 'unit', SWITCH)).toBe(30);
    expect(rateAt(db, acct, 'import', 'standing', SWITCH + HOUR)).toBe(60);
    expect(rateAt(db, acct, 'export', 'unit', Date.UTC(2026, 0, 9, 11))).toBe(15);
    expect(rateAt(db, acct, 'export', 'unit', Date.UTC(2026, 0, 9, 13))).toBe(12);
    expect(rateAt(db, acct, 'import', 'unit', Date.UTC(2024, 0, 1))).toBeNull(); // before any agreement

    const ins = db.prepare('INSERT INTO octopus_halfhours (direction, ts, kwh) VALUES (?, ?, ?)');
    ins.run('import', SWITCH - HH, 2);
    ins.run('import', SWITCH, 2);
    ins.run('import', Date.UTC(2024, 0, 1), 1);
    expect(priceHalfhours(db, acct)).toBe(2);
    const p = db.prepare("SELECT ts, pence FROM octopus_halfhours WHERE direction = 'import' ORDER BY ts").all();
    expect(p).toEqual([
      { ts: Date.UTC(2024, 0, 1), pence: null },
      { ts: SWITCH - HH, pence: 40 },
      { ts: SWITCH, pence: 60 },
    ]);
  });
});

describe('daily money', () => {
  it('sums each London day with its standing charge and finds the latest full day', () => {
    rates();
    const acct = account();
    fillDay('2026-01-11', 'import', 0.25); // 12 kWh at 30p = 360p
    fillDay('2026-01-11', 'export', 0.1); // 4.8 kWh at 12p = 57.6p
    db.prepare('INSERT INTO octopus_halfhours (direction, ts, kwh) VALUES (?, ?, ?)').run('import', londonMidnight('2026-01-12'), 1); // partial day
    priceHalfhours(db, acct);
    const days = dailyMoney(db, acct, 0);
    expect(days.map((d) => d.day)).toEqual(['2026-01-11', '2026-01-12']);
    const d = days[0]!;
    expect(d.importKwh).toBeCloseTo(12);
    expect(d.importPence).toBeCloseTo(360);
    expect(d.standingPence).toBe(60);
    expect(d.exportPence).toBeCloseTo(57.6);
    expect(d.netPence).toBeCloseTo(360 + 60 - 57.6);
    expect(latestFullDay(db)).toBe('2026-01-11');
  });

  it('builds the page view with periods, months and the meter check', () => {
    rates();
    const acct = account();
    db.prepare("INSERT INTO octopus_state (key, value, ts) VALUES ('account', ?, 0)").run(JSON.stringify(acct));
    fillDay('2026-01-11', 'import', 0.25);
    fillDay('2026-01-10', 'import', 0.25);
    priceHalfhours(db, acct);
    db.prepare("INSERT INTO readings_daily (day, ts, samples, e_import_day, e_export_day) VALUES ('2026-01-11', ?, 1, 11.5, 0)").run(londonMidnight('2026-01-11'));
    const v = octopusView(db, Date.UTC(2026, 0, 13));
    expect(v.latest).toBe('2026-01-11');
    expect(v.periods.find((p) => p.key === 'week')!.money.days).toBe(2);
    expect(v.periods.find((p) => p.key === 'day')!.money.importKwh).toBeCloseTo(12);
    expect(v.monthly).toHaveLength(1);
    expect(v.meterVsInverter).toMatchObject({ day: '2026-01-11', inverterImport: 11.5 });
  });
});

describe('events → schedule', () => {
  it('marks upcoming events addable only when the planner can take them', () => {
    const now = Date.UTC(2026, 5, 1, 9);
    const ins = db.prepare("INSERT INTO octopus_events (code, campaign, name, start_at, end_at, participant, updated_at) VALUES (?, 'free_electricity', ?, ?, ?, 0, 0)");
    ins.run('E1', 'One hour', Date.UTC(2026, 5, 2, 12), Date.UTC(2026, 5, 2, 13));
    ins.run('E2', 'Too long', Date.UTC(2026, 5, 3, 12), Date.UTC(2026, 5, 3, 17));
    ins.run('E4', 'Odd length', Date.UTC(2026, 5, 4, 12), Date.UTC(2026, 5, 4, 13, 15));
    ins.run('E3', 'Past', Date.UTC(2026, 4, 1, 12), Date.UTC(2026, 4, 1, 13));
    const v = octopusView(db, now);
    expect(v.upcoming.map((e) => [e.code, e.addable])).toEqual([
      ['E1', true],
      ['E2', false],
      ['E4', true],
    ]);
    expect(v.past.map((e) => e.code)).toEqual(['E3']);
    // 12:00 UTC in June is 13:00 BST
    expect(eventToSchedule(v.upcoming[0]!)).toEqual({ kind: 'free', day: '2026-06-02', time: '13:00', minutes: 60 });
  });
});

describe('syncOctopus', () => {
  /** Tiny fake of the Octopus API, routed by URL. */
  function fakeFetch(calls: string[]): typeof fetch {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url.replace('https://api.octopus.energy/v1', ''));
      if (url.endsWith('/graphql/')) {
        const q = JSON.parse(String(init?.body)).query as string;
        if (q.includes('obtainKrakenToken')) return json({ data: { obtainKrakenToken: { token: 'tok' } } });
        if ((init?.headers as Record<string, string>).authorization !== 'tok') return json({ errors: [{ message: 'no token' }] });
        if (q.includes('viewer')) return json({ data: { viewer: { accounts: [{ number: ACCOUNT }] } } });
        if (q.includes('campaigns'))
          return json({ data: { octoplusAccountInfo: { enrollmentStatus: 'ENROLLED' }, campaigns: { edges: [{ node: { slug: 'free_electricity', name: 'Free Electricity' } }, { node: { slug: 'marketing_x', name: 'X' } }] } } });
        if (q.includes('customerFlexibilityCampaignEvents'))
          return json({
            data: {
              isEnrolledInCustomerFlexibilityCampaign: true,
              customerFlexibilityCampaignEvents: { edges: [{ node: { name: 'FE 1', code: 'FE1', startAt: '2026-06-02T12:00:00+00:00', endAt: '2026-06-02T13:00:00+00:00', isEventParticipant: true } }] },
            },
          });
        if (q.includes('balance')) return json({ data: { account: { balance: 4321 } } });
        if (q.includes('savingSessions')) {
          if (!url.startsWith('https://api.backend.octopus.energy/')) return json({ errors: [{ message: 'Cannot query field savingSessions' }] });
          return json({
            data: {
              savingSessions: {
                events: [{ id: 77, code: 'EVENT_HH', startAt: '2026-01-17T10:00:00+00:00', endAt: '2026-01-17T11:00:00+00:00', eventType: 'WEEKEND_HAPPY_HOUR', capacityStatus: null, tokenCost: 2, rewardPerKwhInOctoPoints: 0, targetRegion: [] }],
                account: { hasJoinedCampaign: true, tokenBalance: 5, signedUpMeterPoint: { regionId: 3 }, joinedEvents: [{ eventId: 77, startAt: '2026-01-17T10:00:00+00:00', endAt: '2026-01-17T11:00:00+00:00', eventType: 'WEEKEND_HAPPY_HOUR' }] },
              },
            },
          });
        }
        return json({ errors: [{ message: 'unexpected query' }] });
      }
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
      if (url.includes(`/accounts/${ACCOUNT}/`)) {
        if (!auth?.startsWith('Basic ')) return json({ detail: 'auth' }, 401);
        return json({
          properties: [
            {
              moved_out_at: null,
              electricity_meter_points: [
                { mpan: MPAN_IN, is_export: false, meters: [{ serial_number: 'DEAD' }, { serial_number: 'S1' }], agreements: account().points[0]!.agreements },
                { mpan: MPAN_OUT, is_export: true, meters: [{ serial_number: 'S2' }], agreements: account().points[1]!.agreements },
              ],
            },
          ],
        });
      }
      const cons = url.match(/meters\/(\w+)\/consumption/);
      if (cons) {
        if (cons[1] === 'DEAD') return json({ count: 0, results: [], next: null });
        const t0 = Date.UTC(2026, 0, 11);
        return json({ count: 2, next: null, results: [0, 1].map((i) => ({ consumption: 0.5, interval_start: iso(t0 + i * HH) })) });
      }
      if (url.includes('/standard-unit-rates/')) return json({ next: null, results: [{ value_inc_vat: url.includes('OUTGOING') ? 12 : 30, valid_from: '2025-01-01T00:00:00Z', valid_to: null }] });
      if (url.includes('/standing-charges/')) return json({ next: null, results: [{ value_inc_vat: 60, valid_from: '2025-01-01T00:00:00Z', valid_to: null }] });
      if (/\/products\/[^/]+\/$/.test(url)) return json({ display_name: 'Test Tariff' });
      return json({ detail: 'not found' }, 404);
    }) as typeof fetch;
  }

  it('discovers the account, stores meter data, prices, tariffs, events and balance', async () => {
    const calls: string[] = [];
    const r = await syncOctopus(db, new OctopusClient('sk_test', fakeFetch(calls)), Date.UTC(2026, 0, 13));
    expect(r).toMatchObject({ ok: true, halfhours: 4, events: 1 });
    expect(getState<OctopusAccount>(db, 'account')!.value.points.map((p) => p.serial)).toEqual(['S1', 'S2']); // skipped the meter with no data
    const hh = db.prepare('SELECT direction, count(*) n, sum(pence) p FROM octopus_halfhours GROUP BY direction ORDER BY direction').all();
    expect(hh).toEqual([
      { direction: 'export', n: 2, p: 12 },
      { direction: 'import', n: 2, p: 30 },
    ]);
    expect(getState<{ name: string; unitPence: number }[]>(db, 'tariffs')!.value.map((t) => [t.name, t.unitPence])).toEqual([
      ['Test Tariff', 30],
      ['Test Tariff', 12],
    ]);
    expect(getState(db, 'balance')!.value).toEqual({ pence: 4321 });
    expect(getState(db, 'octoplus')!.value).toEqual({ status: 'ENROLLED', campaigns: ['Free Electricity'] });
    expect(db.prepare('SELECT code, campaign, participant FROM octopus_events ORDER BY code').all()).toEqual([
      { code: 'FE1', campaign: 'free_electricity', participant: 1 },
      { code: 'ss-77', campaign: 'happy_hour', participant: 1 }, // booked Happy Hour, from the app backend
    ]);
    // The Happy Hour went straight into the schedule; FE1 is months away, so it waits for a later sync.
    expect(db.prepare('SELECT kind, status FROM schedule ORDER BY event_start').all()).toEqual([{ kind: 'free', status: 'scheduled' }]);
    expect(db.prepare("SELECT handled_at FROM octopus_events WHERE code = 'FE1'").pluck().get()).toBeNull();
    expect(getState<{ tokenBalance: number }>(db, 'sessions')!.value.tokenBalance).toBe(5);
    expect(calls.some((c) => c.startsWith('https://api.backend.octopus.energy/'))).toBe(true);
    expect(calls.some((c) => c.includes('marketing_x'))).toBe(false); // only event-like campaigns are queried
    // Second run: nothing new; account comes from the cache.
    const before = calls.length;
    const r2 = await syncOctopus(db, new OctopusClient('sk_test', fakeFetch(calls)), Date.UTC(2026, 0, 13, 0, 30));
    expect(r2.halfhours).toBe(0);
    expect(calls.slice(before).some((c) => c.includes(`/accounts/${ACCOUNT}/`))).toBe(false);
  });

  it('records a failure without throwing', async () => {
    const broken = (async () => new Response('{"errors":[{"message":"Invalid API key"}]}', { status: 400 })) as unknown as typeof fetch;
    const r = await syncOctopus(db, new OctopusClient('bad', broken));
    expect(r.ok).toBe(false);
    expect(getState<{ ok: boolean; error: string }>(db, 'sync')!.value).toMatchObject({ ok: false, error: 'Octopus GraphQL: Invalid API key' });
  });
});
