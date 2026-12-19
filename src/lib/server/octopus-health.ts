import type Database from 'better-sqlite3';
import { londonDay, londonHHMM } from '#lib/london.ts';
import { getState, setState } from './octopus.ts';
import type { PushMessage } from './push.ts';

/**
 * Is the site still in step with Octopus? Each part of the sync that feeds the schedule is tracked:
 * when it last worked, and since when it has been failing. A failure that lasts ALERT_AFTER sends one
 * notification, and recovery sends another. The Octopus page shows the same thing.
 */

export const WATCHED: Record<string, string> = {
  account: 'your Octopus account',
  events: 'free electricity sessions',
  sessions: 'Happy Hours, Power Ups and Saving Sessions',
};
export const ALERT_AFTER = 2 * 3_600_000;

export interface PartHealth {
  okAt: number | null;
  failingSince: number | null;
  error: string | null;
  alerted: boolean;
}
export type Health = Record<string, PartHealth>;

const when = (t: number, now: number) => (londonDay(t) === londonDay(now) ? londonHHMM(t) : `${londonDay(t).slice(8)}/${londonDay(t).slice(5, 7)} ${londonHHMM(t)}`);

/** Record this sync's outcome per part (null = worked). Returns notifications to send. */
export function updateHealth(db: Database.Database, results: Record<string, string | null>, now = Date.now()): PushMessage[] {
  const health: Health = getState<Health>(db, 'health')?.value ?? {};
  const out: PushMessage[] = [];
  for (const [part, error] of Object.entries(results)) {
    if (!WATCHED[part]) continue;
    const h = health[part] ?? { okAt: null, failingSince: null, error: null, alerted: false };
    if (error == null) {
      if (h.alerted) out.push({ title: 'Octopus sync is working again', body: `Reading ${WATCHED[part]} again; the schedule is up to date.`, url: '/octopus', tag: `octopus-health-${part}` });
      health[part] = { okAt: now, failingSince: null, error: null, alerted: false };
    } else {
      const since = h.failingSince ?? now;
      const alert = !h.alerted && now - since >= ALERT_AFTER;
      if (alert)
        out.push({
          title: 'Out of step with Octopus',
          body: `Can’t read ${WATCHED[part]} since ${when(since, now)}: ${error}. New bookings won’t be scheduled until this is fixed.`,
          url: '/octopus',
          tag: `octopus-health-${part}`,
        });
      health[part] = { okAt: h.okAt, failingSince: since, error, alerted: h.alerted || alert };
    }
  }
  setState(db, 'health', health, now);
  return out;
}

/** Parts currently failing, for the page. */
export function healthProblems(db: Database.Database) {
  const health = getState<Health>(db, 'health')?.value ?? {};
  return Object.entries(health)
    .filter(([part, h]) => WATCHED[part] && h.failingSince != null)
    .map(([part, h]) => ({ part, what: WATCHED[part]!, since: h.failingSince!, okAt: h.okAt, error: h.error }));
}
