/**
 * Octopus Energy sync: smart-meter half-hours, tariff prices, account balance and Octoplus campaign events.
 * Runs on the website (it has internet access; the collector doesn't need any of this).
 *
 * API: REST at api.octopus.energy/v1 with the personal API key as the Basic-auth user, and Kraken GraphQL at
 * /v1/graphql/ with a token from obtainKrakenToken. Everything account-specific (account number, MPANs, meter
 * serials) is discovered from the key at runtime and kept only in the database, never in the repo.
 *
 * Event queries were checked against the live schema in Dec 2026: free electricity sessions come from
 * `customerFlexibilityCampaignEvents` (campaign slug free_electricity) on the public API; Happy Hours, Power Ups
 * and Saving Sessions from `savingSessions` on the app backend (octopus-sessions.ts).
 */
import type Database from 'better-sqlite3';
import { notifyNewSlots } from './happy-hours.ts';
import { handleNewEvents, notifyChanges, notifyEvents, notifyJoinFailures, type HandledEvent } from './octoplus-auto.ts';
import { updateHealth } from './octopus-health.ts';
import { syncSessions, type JoinFailure, type SessionChange } from './octopus-sessions.ts';
import { sendPush } from './push.ts';

const REST = 'https://api.octopus.energy/v1';
const GRAPHQL = 'https://api.octopus.energy/v1/graphql/';
/** Octopus's app backend: Saving Sessions, Happy Hours, Power Ups. Undocumented; same token works. */
export const BACKEND_GRAPHQL = 'https://api.backend.octopus.energy/v1/graphql/';
const HALF_HOUR = 30 * 60_000;
const DAY = 86_400_000;

export type Direction = 'import' | 'export';
type Fetch = typeof fetch;

interface Agreement {
  tariff_code: string;
  valid_from: string;
  valid_to: string | null;
}
interface MeterPoint {
  mpan: string;
  is_export: boolean;
  meters: { serial_number: string }[];
  agreements: Agreement[];
}

export interface OctopusAccount {
  number: string;
  points: { direction: Direction; mpan: string; serial: string | null; agreements: Agreement[] }[];
}

export interface TariffInfo {
  direction: Direction;
  tariffCode: string;
  productCode: string;
  name: string;
  unitPence: number | null;
  standingPence: number | null;
}

export interface SyncResult {
  ok: boolean;
  error?: string;
  halfhours: number;
  events: number;
  /** New events this sync added to the schedule (or couldn't). */
  handled: HandledEvent[];
}

/** E-1R-OE-FIX-18M-26-09-11-N → OE-FIX-18M-26-09-11 */
export function productCode(tariffCode: string): string {
  return tariffCode.replace(/^[EG]-\d+R-/, '').replace(/-[A-P]$/, '');
}

const ms = (iso: string) => new Date(iso).getTime();

export class OctopusClient {
  private token: { value: string; at: number } | null = null;
  constructor(
    private apiKey: string,
    private fetchFn: Fetch = fetch,
  ) {}

  private get basic() {
    return 'Basic ' + Buffer.from(`${this.apiKey}:`).toString('base64');
  }

  async rest<T>(path: string, auth = false): Promise<T> {
    const url = path.startsWith('http') ? path : REST + path;
    const r = await this.fetchFn(url, { headers: auth ? { authorization: this.basic } : {}, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`Octopus ${r.status} for ${url.replace(REST, '').split('?')[0]}`);
    return (await r.json()) as T;
  }

  /** Every page of a paginated REST list. */
  async restAll<T>(path: string, auth = false): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = path;
    for (let i = 0; next && i < 50; i++) {
      const page: { results: T[]; next: string | null } = await this.rest(next, auth);
      out.push(...page.results);
      next = page.next;
    }
    return out;
  }

  async gql<T>(query: string, variables: Record<string, unknown> = {}, backend = false): Promise<T> {
    if (!this.token || Date.now() - this.token.at > 50 * 60_000) {
      const t = await this.post<{ obtainKrakenToken: { token: string } }>(
        'mutation($k: String!) { obtainKrakenToken(input: { APIKey: $k }) { token } }',
        { k: this.apiKey },
      );
      this.token = { value: t.obtainKrakenToken.token, at: Date.now() };
    }
    return this.post<T>(query, variables, this.token.value, backend ? BACKEND_GRAPHQL : GRAPHQL);
  }

  private async post<T>(query: string, variables: Record<string, unknown>, token?: string, url = GRAPHQL): Promise<T> {
    const r = await this.fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: token } : {}) },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await r.json()) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length) throw new Error(`Octopus GraphQL: ${body.errors[0]!.message}`);
    if (!body.data) throw new Error(`Octopus GraphQL ${r.status}`);
    return body.data;
  }
}

// ───────────────────────── state helpers ─────────────────────────

export function getState<T>(db: Database.Database, key: string): { value: T; ts: number } | null {
  const row = db.prepare('SELECT value, ts FROM octopus_state WHERE key = ?').get(key) as { value: string; ts: number } | undefined;
  return row ? { value: JSON.parse(row.value) as T, ts: row.ts } : null;
}
export function setState(db: Database.Database, key: string, value: unknown, now = Date.now()) {
  db.prepare('INSERT INTO octopus_state (key, value, ts) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts').run(
    key,
    JSON.stringify(value),
    now,
  );
}

// ───────────────────────── sync steps ─────────────────────────

/** Account number and meter points; picks the meter on each point that actually has half-hourly data. */
export async function discoverAccount(client: OctopusClient): Promise<OctopusAccount> {
  const v = await client.gql<{ viewer: { accounts: { number: string }[] } }>('{ viewer { accounts { number } } }');
  const number = v.viewer.accounts[0]?.number;
  if (!number) throw new Error('No Octopus account found for this API key');
  const acc = await client.rest<{ properties: { moved_out_at: string | null; electricity_meter_points: MeterPoint[] }[] }>(`/accounts/${number}/`, true);
  const property = acc.properties.find((p) => !p.moved_out_at) ?? acc.properties[0];
  const points: OctopusAccount['points'] = [];
  for (const mp of property?.electricity_meter_points ?? []) {
    let serial: string | null = null;
    for (const m of mp.meters) {
      const c = await client.rest<{ count: number }>(`/electricity-meter-points/${mp.mpan}/meters/${m.serial_number}/consumption/?page_size=1`, true);
      if (c.count > 0) {
        serial = m.serial_number;
        break;
      }
    }
    points.push({ direction: mp.is_export ? 'export' : 'import', mpan: mp.mpan, serial, agreements: mp.agreements });
  }
  return { number, points };
}

function agreementAt(agreements: Agreement[], t: number): Agreement | undefined {
  return agreements.find((a) => ms(a.valid_from) <= t && (a.valid_to == null || ms(a.valid_to) > t));
}

/** Fetch new half-hours since the last one stored. */
async function syncHalfhours(db: Database.Database, client: OctopusClient, acct: OctopusAccount, now: number): Promise<number> {
  const ins = db.prepare(
    `INSERT INTO octopus_halfhours (direction, ts, kwh) VALUES (?, ?, ?)
     ON CONFLICT(direction, ts) DO UPDATE SET kwh = excluded.kwh, pence = CASE WHEN kwh = excluded.kwh THEN pence ELSE NULL END
     WHERE kwh IS NOT excluded.kwh`,
  );
  let added = 0;
  for (const p of acct.points) {
    if (!p.serial) continue;
    const last = db.prepare('SELECT max(ts) FROM octopus_halfhours WHERE direction = ?').pluck().get(p.direction) as number | null;
    // Re-read the last day each time: the meter sometimes back-fills late half-hours.
    const from = last != null ? new Date(last - DAY).toISOString() : new Date(now - 400 * DAY).toISOString();
    const rows = await client.restAll<{ consumption: number; interval_start: string }>(
      `/electricity-meter-points/${p.mpan}/meters/${p.serial}/consumption/?period_from=${encodeURIComponent(from)}&order_by=period&page_size=25000`,
      true,
    );
    db.transaction(() => {
      for (const r of rows) added += ins.run(p.direction, ms(r.interval_start), r.consumption).changes;
    })();
  }
  return added;
}

/** Prices for every agreement that overlaps the meter data we hold, plus the current one. */
async function syncRates(db: Database.Database, client: OctopusClient, acct: OctopusAccount, now: number) {
  const ins = db.prepare(
    'INSERT INTO octopus_rates (direction, tariff_code, kind, valid_from, valid_to, pence) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET valid_to = excluded.valid_to, pence = excluded.pence',
  );
  for (const p of acct.points) {
    const first = (db.prepare('SELECT min(ts) FROM octopus_halfhours WHERE direction = ?').pluck().get(p.direction) as number | null) ?? now;
    for (const a of p.agreements) {
      const aFrom = ms(a.valid_from);
      const aTo = a.valid_to ? ms(a.valid_to) : Infinity;
      if (aTo <= first || aFrom > now) continue;
      const periodFrom = new Date(Math.max(aFrom, first - DAY)).toISOString();
      const product = productCode(a.tariff_code);
      const base = `/products/${product}/electricity-tariffs/${a.tariff_code}`;
      for (const kind of ['unit', 'standing'] as const) {
        const path = `${base}/${kind === 'unit' ? 'standard-unit-rates' : 'standing-charges'}/?period_from=${encodeURIComponent(periodFrom)}&page_size=1500`;
        const rows = await client.restAll<{ value_inc_vat: number; valid_from: string; valid_to: string | null }>(path);
        db.transaction(() => {
          for (const r of rows) ins.run(p.direction, a.tariff_code, kind, ms(r.valid_from), r.valid_to ? ms(r.valid_to) : null, r.value_inc_vat);
        })();
      }
    }
  }
}

/** Unit rate (p/kWh) or standing charge (p/day) in force at t. */
export function rateAt(db: Database.Database, acct: OctopusAccount, direction: Direction, kind: 'unit' | 'standing', t: number): number | null {
  const p = acct.points.find((x) => x.direction === direction);
  const a = p && agreementAt(p.agreements, t);
  if (!a) return null;
  const r = db
    .prepare(
      'SELECT pence FROM octopus_rates WHERE direction = ? AND tariff_code = ? AND kind = ? AND valid_from <= ? AND (valid_to IS NULL OR valid_to > ?) ORDER BY valid_from DESC LIMIT 1',
    )
    .pluck()
    .get(direction, a.tariff_code, kind, t, t) as number | undefined;
  return r ?? null;
}

/** Fill in pence for half-hours priced at the rate in force at the time. */
export function priceHalfhours(db: Database.Database, acct: OctopusAccount): number {
  const rows = db.prepare('SELECT direction, ts, kwh FROM octopus_halfhours WHERE pence IS NULL').all() as { direction: Direction; ts: number; kwh: number }[];
  const upd = db.prepare('UPDATE octopus_halfhours SET pence = ? WHERE direction = ? AND ts = ?');
  let n = 0;
  db.transaction(() => {
    for (const r of rows) {
      const rate = rateAt(db, acct, r.direction, 'unit', r.ts);
      if (rate == null) continue;
      upd.run(r.kwh * rate, r.direction, r.ts);
      n++;
    }
  })();
  return n;
}

async function syncTariffs(db: Database.Database, client: OctopusClient, acct: OctopusAccount, now: number) {
  const out: TariffInfo[] = [];
  for (const p of acct.points) {
    const a = agreementAt(p.agreements, now);
    if (!a) continue;
    const product = productCode(a.tariff_code);
    let name = product;
    try {
      name = (await client.rest<{ display_name: string }>(`/products/${product}/`)).display_name || product;
    } catch {
      /* product pages for old tariffs can vanish; the code will do */
    }
    out.push({
      direction: p.direction,
      tariffCode: a.tariff_code,
      productCode: product,
      name,
      unitPence: rateAt(db, acct, p.direction, 'unit', now),
      standingPence: rateAt(db, acct, p.direction, 'standing', now),
    });
  }
  setState(db, 'tariffs', out, now);
}

/** Campaign slugs worth looking at for events (free electricity, saving sessions, power-ups, ...). */
const EVENT_CAMPAIGN = /free|saving|power|turn|flex/i;

async function syncEvents(db: Database.Database, client: OctopusClient, acct: OctopusAccount, now: number): Promise<number> {
  const mpan = acct.points.find((p) => p.direction === 'import')?.mpan;
  if (!mpan) return 0;
  const info = await client.gql<{
    octoplusAccountInfo: { enrollmentStatus: string } | null;
    campaigns: { edges: { node: { slug: string; name: string } }[] };
  }>('query($a: String!) { octoplusAccountInfo(accountNumber: $a) { enrollmentStatus } campaigns(accountNumber: $a, first: 100) { edges { node { slug name } } } }', {
    a: acct.number,
  });
  const campaigns = info.campaigns.edges.map((e) => e.node).filter((c) => EVENT_CAMPAIGN.test(c.slug));
  const enrolled: string[] = [];
  const upsert = db.prepare(
    `INSERT INTO octopus_events (code, campaign, name, start_at, end_at, participant, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code) DO UPDATE SET campaign = excluded.campaign, name = excluded.name, start_at = excluded.start_at, end_at = excluded.end_at,
       participant = excluded.participant, updated_at = excluded.updated_at`,
  );
  let n = 0;
  for (const c of campaigns) {
    try {
      const r = await client.gql<{
        isEnrolledInCustomerFlexibilityCampaign: boolean;
        customerFlexibilityCampaignEvents: { edges: { node: { name: string; code: string; startAt: string; endAt: string; isEventParticipant: boolean } }[] } | null;
      }>(
        `query($a: String!, $m: String!, $s: String!) {
          isEnrolledInCustomerFlexibilityCampaign(accountNumber: $a, supplyPointIdentifier: $m, campaignSlug: $s)
          customerFlexibilityCampaignEvents(accountNumber: $a, supplyPointIdentifier: $m, campaignSlug: $s, first: 50) {
            edges { node { name code startAt endAt isEventParticipant } } } }`,
        { a: acct.number, m: mpan, s: c.slug },
      );
      if (r.isEnrolledInCustomerFlexibilityCampaign) enrolled.push(c.name);
      db.transaction(() => {
        for (const e of r.customerFlexibilityCampaignEvents?.edges ?? []) {
          const ev = e.node;
          upsert.run(ev.code, c.slug, ev.name, ms(ev.startAt), ms(ev.endAt), ev.isEventParticipant ? 1 : 0, now);
          n++;
        }
      })();
    } catch {
      /* some campaigns have no events endpoint; skip them */
    }
  }
  setState(db, 'octoplus', { status: info.octoplusAccountInfo?.enrollmentStatus ?? null, campaigns: enrolled }, now);
  return n;
}

async function syncBalance(db: Database.Database, client: OctopusClient, acct: OctopusAccount, now: number) {
  const r = await client.gql<{ account: { balance: number } }>('query($a: String!) { account(accountNumber: $a) { balance(includeAllLedgers: true) } }', {
    a: acct.number,
  });
  setState(db, 'balance', { pence: r.account.balance }, now);
}

/** One full sync. Each step is independent: a failure in one is recorded and the others still run. */
export async function syncOctopus(db: Database.Database, client: OctopusClient, now = Date.now()): Promise<SyncResult> {
  const errors: string[] = [];
  let halfhours = 0;
  let events = 0;
  let acct: OctopusAccount;
  try {
    // Rediscover daily: tariffs change on renewal, meters get swapped.
    const cached = getState<OctopusAccount>(db, 'account');
    if (cached && now - cached.ts < DAY) acct = cached.value;
    else {
      acct = await discoverAccount(client);
      setState(db, 'account', acct, now);
    }
  } catch (e) {
    const error = (e as Error).message;
    setState(db, 'sync', { ok: false, error, at: now }, now);
    await alert(db, updateHealth(db, { account: error }, now), now);
    return { ok: false, error, halfhours: 0, events: 0, handled: [] };
  }
  const results: Record<string, string | null> = { account: null };
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      results[name] = null;
    } catch (e) {
      results[name] = (e as Error).message;
      errors.push(`${name}: ${(e as Error).message}`);
    }
  };
  await step('meter', async () => (halfhours = await syncHalfhours(db, client, acct, now)));
  await step('prices', () => syncRates(db, client, acct, now));
  priceHalfhours(db, acct);
  await step('tariff', () => syncTariffs(db, client, acct, now));
  await step('events', async () => (events = await syncEvents(db, client, acct, now)));
  const handled = await octoplusPart(db, client, acct, now, step, results);
  await step('balance', () => syncBalance(db, client, acct, now));
  await alert(db, updateHealth(db, results, now), now);
  const ok = errors.length === 0;
  setState(db, 'sync', { ok, error: errors.join('; ') || null, at: now }, now);
  return { ok, error: errors.join('; ') || undefined, halfhours, events, handled };
}

type Step = (name: string, fn: () => Promise<unknown>) => Promise<void>;

/**
 * Saving Sessions, Happy Hours and Power Ups: read (joining new Saving Sessions), schedule anything new,
 * send notifications. Shared by the full sync and the quick one.
 */
async function octoplusPart(db: Database.Database, client: OctopusClient, acct: OctopusAccount, now: number, step: Step, results: Record<string, string | null>) {
  let changes: SessionChange[] = [];
  let failures: JoinFailure[] = [];
  await step('sessions', async () => {
    const r = await syncSessions(db, client, acct, now);
    changes = r.changes;
    failures = r.joinFailures;
  });
  // New events go straight into the schedule, then out as notifications (never fails the sync).
  const handled = handleNewEvents(db, now);
  try {
    await notifyChanges(db, changes, now);
    await notifyJoinFailures(db, failures, now);
    await notifyEvents(db, handled, now);
    if (results.sessions === null) await notifyNewSlots(db, now);
  } catch (e) {
    console.error('push: sending failed:', e);
  }
  for (const h of handled) console.log(`octopus: new event ${h.code}: ${h.result}, ${h.message}`);
  return handled;
}

/**
 * Quick sync, every 10 minutes: only the Octoplus part, because Saving Sessions are often announced on the
 * day and the battery needs a couple of hours to charge.
 */
export async function syncOctoplusQuick(db: Database.Database, client: OctopusClient, now = Date.now()) {
  const results: Record<string, string | null> = {};
  let acct = getState<OctopusAccount>(db, 'account')?.value;
  try {
    if (!acct) {
      acct = await discoverAccount(client);
      setState(db, 'account', acct, now);
    }
    results.account = null;
  } catch (e) {
    await alert(db, updateHealth(db, { account: (e as Error).message }, now), now);
    return;
  }
  const step: Step = async (name, fn) => {
    try {
      await fn();
      results[name] = null;
    } catch (e) {
      results[name] = (e as Error).message;
    }
  };
  await octoplusPart(db, client, acct, now, step, results);
  await alert(db, updateHealth(db, results, now), now);
}

async function alert(db: Database.Database, msgs: { title: string; body: string; url?: string; tag?: string }[], now: number) {
  for (const m of msgs) {
    console.warn(`octopus: ${m.title}: ${m.body}`);
    await sendPush(db, m, { ttlSeconds: 12 * 3600, now }).catch((e) => console.error('push: sending failed:', e));
  }
}

export { HALF_HOUR };
