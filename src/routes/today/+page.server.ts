import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db.ts';
import { londonDay, londonMidnight, nextLondonDay } from '#lib/london.ts';
import { daySummary, flowSeries } from '#lib/server/today.ts';
import { serverConfig } from '#lib/server/config.ts';

export const load: PageServerLoad = ({ url }) => {
  const db = getDb();
  const now = Date.now();
  const today = londonDay(now);
  const asked = url.searchParams.get('day') ?? '';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(asked) && asked <= today && !Number.isNaN(londonMidnight(asked)) ? asked : today;
  return {
    now,
    day,
    today,
    prev: londonDay(londonMidnight(day) - 12 * 3_600_000),
    next: day < today ? nextLondonDay(day) : null,
    batteryKwh: serverConfig.batteryKwh,
    series: flowSeries(db, day),
    summary: daySummary(db, day, day === today),
  };
};
