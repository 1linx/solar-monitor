import type Database from 'better-sqlite3';
import type { OctopusAccount, OctopusClient } from './octopus.ts';
import { setState } from './octopus.ts';
import { cancelEvent } from './schedule.ts';

/**
 * Octoplus Saving Sessions, from Octopus's app backend (api.backend.octopus.energy): the scheme behind
 * Weekend Happy Hours (free hours bought with tokens), Power Ups (free electricity) and Saving Sessions
 * (use less, earn points and tokens).
 *
 * Ported from BottlecapDave/HomeAssistant-OctopusEnergy, api_client/__init__.py
 * (backend_octoplus_saving_session_query, power_up_event_types / power_down_event_types), and checked
 * against a live account in Dec 2026. The API is undocumented, so every response is checked field by field:
 * if Octopus changes it, the sync reports exactly what changed instead of scheduling from bad data.
 */

export const SESSIONS_QUERY = `query($a: String!) { savingSessions {
  events(includeDev: false) { id code startAt endAt eventType capacityStatus tokenCost rewardPerKwhInOctoPoints targetRegion { regionId } }
  account(accountNumber: $a) { hasJoinedCampaign tokenBalance signedUpMeterPoint { regionId }
    joinedEvents { eventId startAt endAt eventType } } } }`;

/** Octopus event type → our campaign name in octopus_events. */
export const SESSION_CAMPAIGNS: Record<string, { campaign: string; name: string }> = {
  WEEKEND_HAPPY_HOUR: { campaign: 'happy_hour', name: 'Happy Hour' },
  TURN_UP: { campaign: 'power_up', name: 'Power Up' },
  TURN_DOWN: { campaign: 'saving_session', name: 'Saving Session' },
};
const OUR_CAMPAIGNS = Object.values(SESSION_CAMPAIGNS).map((c) => c.campaign);

export interface HappySlot {
  id: string;
  code: string;
  startAt: number;
  endAt: number;
  tokenCost: number;
  capacity: string | null;
}

export interface SessionsState {
  joinedCampaign: boolean;
  tokenBalance: number;
  region: string | null;
  /** Happy Hour slots still to come that aren't booked. */
  slots: HappySlot[];
  /** Event types Octopus sent that this app doesn't know (a sign the scheme changed). */
  unknownTypes: string[];
}

export interface SessionChange {
  kind: 'cancelled' | 'moved';
  code: string;
  campaign: string;
  name: string;
  startAt: number;
  endAt: number;
}

// ---- strict parsing ----

class Drift extends Error {}
const fail = (what: string): never => {
  throw new Drift(`Octopus Saving Sessions response changed (${what})`);
};
const obj = (v: unknown, what: string) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : fail(`${what} missing`));
const arr = (v: unknown, what: string) => (Array.isArray(v) ? (v as unknown[]) : fail(`${what} is not a list`));
const str = (v: unknown, what: string) => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : fail(`${what} missing`));
const time = (v: unknown, what: string) => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : fail(`${what} is not a date`);
};
const int = (v: unknown, what: string) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : fail(`${what} is not a whole number`);
};

export interface ParsedSessions {
  joinedCampaign: boolean;
  tokenBalance: number;
  region: string | null;
  events: { id: string; code: string; startAt: number; endAt: number; type: string; capacity: string | null; tokenCost: number | null }[];
  joined: { id: string; startAt: number; endAt: number; type: string }[];
}

export function parseSessions(data: unknown): ParsedSessions {
  const ss = obj(obj(data, 'data').savingSessions, 'savingSessions');
  const events = arr(ss.events, 'events').map((x, i) => {
    const e = obj(x, `event ${i}`);
    const startAt = time(e.startAt, 'event startAt');
    const endAt = time(e.endAt, 'event endAt');
    if (endAt <= startAt) fail('an event ends before it starts');
    return {
      id: str(e.id, 'event id'),
      code: str(e.code, 'event code'),
      startAt,
      endAt,
      type: str(e.eventType, 'eventType'),
      capacity: typeof e.capacityStatus === 'string' ? e.capacityStatus : null,
      tokenCost: e.tokenCost == null ? null : int(e.tokenCost, 'tokenCost'),
    };
  });
  const acc = obj(ss.account, 'account');
  if (typeof acc.hasJoinedCampaign !== 'boolean') fail('hasJoinedCampaign missing');
  const joined = arr(acc.joinedEvents, 'joinedEvents').map((x, i) => {
    const e = obj(x, `joined event ${i}`);
    return { id: str(e.eventId, 'joined eventId'), startAt: time(e.startAt, 'joined startAt'), endAt: time(e.endAt, 'joined endAt'), type: str(e.eventType, 'joined eventType') };
  });
  const smp = acc.signedUpMeterPoint as { regionId?: unknown } | null | undefined;
  return {
    joinedCampaign: acc.hasJoinedCampaign as boolean,
    tokenBalance: acc.tokenBalance == null ? 0 : int(acc.tokenBalance, 'tokenBalance'),
    region: smp?.regionId != null ? String(smp.regionId) : null,
    events,
    joined,
  };
}

// ---- sync ----

const KEEP_PAST = 30 * 86_400_000;

/**
 * Store what the account has joined or booked (as octopus_events, so the automatic scheduling picks them up),
 * and the Happy Hour slots still open. A future booking that disappears was cancelled in the Octopus app:
 * its automatic charge comes off the schedule. A booking whose time changed is scheduled again.
 */
export function applySessions(db: Database.Database, p: ParsedSessions, now = Date.now()): { joined: number; changes: SessionChange[] } {
  const byId = new Map(p.events.map((e) => [e.id, e]));
  const unknown = new Set<string>();
  const changes: SessionChange[] = [];
  const getRow = db.prepare('SELECT start_at, end_at, auto_result, gone_at, handled_at FROM octopus_events WHERE code = ?');
  const insert = db.prepare(
    `INSERT INTO octopus_events (code, campaign, name, start_at, end_at, participant, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(code) DO UPDATE SET campaign = excluded.campaign, name = excluded.name, start_at = excluded.start_at, end_at = excluded.end_at,
       participant = 1, updated_at = excluded.updated_at`,
  );
  const findSched = db.prepare("SELECT id FROM schedule WHERE kind = ? AND event_start = ? AND event_end = ? AND status = 'scheduled' ORDER BY id DESC LIMIT 1");
  const kindOf = (campaign: string) => (campaign === 'saving_session' ? 'low' : 'free');
  const unschedule = (campaign: string, start: number, end: number) => {
    const id = findSched.pluck().get(kindOf(campaign), start, end) as number | undefined;
    if (id) cancelEvent(db, id, now);
  };

  let joined = 0;
  const live = new Set<string>();
  db.transaction(() => {
    for (const j of p.joined) {
      const c = SESSION_CAMPAIGNS[j.type];
      if (!c) {
        unknown.add(j.type);
        continue;
      }
      if (j.endAt < now - KEEP_PAST) continue;
      const code = `ss-${j.id}`;
      live.add(code);
      const ev = byId.get(j.id);
      const startAt = ev?.startAt ?? j.startAt;
      const endAt = ev?.endAt ?? j.endAt;
      const old = getRow.get(code) as { start_at: number; end_at: number; auto_result: string | null; gone_at: number | null; handled_at: number | null } | undefined;
      insert.run(code, c.campaign, c.name, startAt, endAt, now);
      joined++;
      if (!old) continue;
      const moved = old.start_at !== startAt || old.end_at !== endAt;
      if (moved && old.auto_result === 'scheduled' && old.start_at > now) unschedule(c.campaign, old.start_at, old.end_at);
      // Booked again after a cancellation, or moved: let the automatic scheduling deal with it afresh.
      if ((moved && startAt > now) || old.gone_at) {
        db.prepare('UPDATE octopus_events SET handled_at = NULL, auto_result = NULL, auto_message = NULL, gone_at = NULL WHERE code = ?').run(code);
        if (moved && old.handled_at) changes.push({ kind: 'moved', code, campaign: c.campaign, name: c.name, startAt, endAt });
      }
    }
    for (const e of p.events) if (!SESSION_CAMPAIGNS[e.type]) unknown.add(e.type);

    // Future bookings no longer listed: cancelled in the Octopus app.
    const ours = db
      .prepare(`SELECT code, campaign, name, start_at, end_at, auto_result FROM octopus_events WHERE campaign IN (${OUR_CAMPAIGNS.map(() => '?').join(',')}) AND gone_at IS NULL AND start_at > ?`)
      .all(...OUR_CAMPAIGNS, now) as { code: string; campaign: string; name: string; start_at: number; end_at: number; auto_result: string | null }[];
    for (const r of ours) {
      if (live.has(r.code)) continue;
      db.prepare('UPDATE octopus_events SET gone_at = ? WHERE code = ?').run(now, r.code);
      if (r.auto_result === 'scheduled' || r.auto_result === 'already') unschedule(r.campaign, r.start_at, r.end_at);
      changes.push({ kind: 'cancelled', code: r.code, campaign: r.campaign, name: r.name, startAt: r.start_at, endAt: r.end_at });
    }
  })();

  const bookedIds = new Set(p.joined.map((j) => j.id));
  const slots: HappySlot[] = p.events
    .filter((e) => e.type === 'WEEKEND_HAPPY_HOUR' && e.startAt > now && !bookedIds.has(e.id))
    .map((e) => ({ id: e.id, code: e.code, startAt: e.startAt, endAt: e.endAt, tokenCost: e.tokenCost ?? 0, capacity: e.capacity }))
    .sort((a, b) => a.startAt - b.startAt);
  const state: SessionsState = { joinedCampaign: p.joinedCampaign, tokenBalance: p.tokenBalance, region: p.region, slots, unknownTypes: [...unknown] };
  setState(db, 'sessions', state, now);
  return { joined, changes };
}

export async function syncSessions(db: Database.Database, client: OctopusClient, acct: OctopusAccount, now = Date.now()) {
  const data = await client.gql<unknown>(SESSIONS_QUERY, { a: acct.number }, true);
  return applySessions(db, parseSessions(data), now);
}
