import { londonDay, londonMidnight, londonTime, nextLondonDay } from './london.ts';

/**
 * Turning an Octopus event into a grid-charge window. Shared by the Schedule page (live preview)
 * and the server (the real thing), so both always agree.
 *
 *   free  Free electricity: charge from 1 minute into the event until 1 minute before it ends.
 *         The battery is held full for the rest of it, so the house runs on free power.
 *   low   Low-use hour: charge in the LOW_USE_LEAD_MIN before it starts, ending 1 minute before,
 *         so the battery is full when it begins (and held full until then).
 *
 * Inverter charge windows can't cross midnight, so neither can a planned charge.
 */

export type EventKind = 'free' | 'low';

/** ~6.4 kWh at ~3.4 kW is under 2 h from empty; 2½ h leaves room for the slow top end. */
export const LOW_USE_LEAD_MIN = 150;
/** Lengths offered on the Schedule page. Octopus events of any length in between are fine too. */
export const EVENT_LENGTHS = [30, 60, 120, 180] as const;
export const MIN_EVENT_MIN = 15;
export const MAX_EVENT_MIN = 240;
export const validLength = (m: number) => Number.isInteger(m) && m >= MIN_EVENT_MIN && m <= MAX_EVENT_MIN;
export const MAX_DAYS_AHEAD = 60;

const MIN = 60_000;

export type Plan =
  | { ok: true; eventStart: number; eventEnd: number; chargeStart: number; chargeEnd: number; note: string | null }
  | { ok: false; error: string };

export function planEvent(kind: EventKind, day: string, time: string, minutes: number, now = Date.now()): Plan {
  if (kind !== 'free' && kind !== 'low') return { ok: false, error: 'Choose free electricity or low-use hour.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(time)) return { ok: false, error: 'Enter a date and a start time.' };
  if (!validLength(minutes)) return { ok: false, error: 'Choose how long it lasts.' };

  const eventStart = londonTime(day, time);
  const eventEnd = eventStart + minutes * MIN;
  if (!Number.isFinite(eventStart)) return { ok: false, error: 'That date or time is not valid.' };
  if (eventEnd <= now) return { ok: false, error: 'That time has already passed.' };
  if (eventStart - now > MAX_DAYS_AHEAD * 86_400_000) return { ok: false, error: `You can schedule up to ${MAX_DAYS_AHEAD} days ahead.` };

  let chargeStart = kind === 'free' ? eventStart + MIN : eventStart - LOW_USE_LEAD_MIN * MIN;
  let chargeEnd = kind === 'free' ? eventEnd - MIN : eventStart - MIN;
  const notes: string[] = [];

  if (chargeEnd <= now + 2 * MIN) return { ok: false, error: 'Too late: the charge would already be over.' };
  if (chargeStart < now + MIN) {
    chargeStart = now + MIN;
    notes.push('starts straight away');
  }
  // Windows can't cross midnight.
  if (londonDay(chargeStart) !== londonDay(chargeEnd)) {
    if (kind === 'low') {
      chargeStart = londonMidnight(londonDay(chargeEnd));
      notes.push('can’t charge across midnight, so it starts at 00:00');
    } else {
      chargeEnd = londonMidnight(nextLondonDay(londonDay(chargeStart))) - MIN;
      notes.push('can’t charge across midnight, so it stops at 23:59');
    }
  }
  if (chargeEnd - chargeStart < 10 * MIN) return { ok: false, error: 'Not enough time left to charge for this one.' };
  if (kind === 'low' && chargeEnd - chargeStart < (LOW_USE_LEAD_MIN - 1) * MIN) {
    const m = Math.round((chargeEnd - chargeStart) / MIN);
    notes.push(`only ${m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`} to charge, so it may not be full`);
  }
  return { ok: true, eventStart, eventEnd, chargeStart, chargeEnd, note: notes.length ? notes.join('; ') : null };
}

export const KIND_LABEL: Record<EventKind, string> = { free: 'Free electricity', low: 'Low-use hour' };
