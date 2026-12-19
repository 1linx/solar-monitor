import type { PageServerLoad } from './$types';
import { getDb } from '#lib/server/db.ts';
import { londonDay, londonMidnight, nextLondonDay } from '#lib/london.ts';
import { arrayMeta, dailyYields, dayStats, daySeries, mappingCheck } from '#lib/server/arrays.ts';
import { ARRAYS } from '#lib/server/config.ts';

const YIELD_DAYS = 30;

export const load: PageServerLoad = ({ url }) => {
  const db = getDb();
  const now = Date.now();
  const today = londonDay(now);
  const asked = url.searchParams.get('day') ?? '';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(asked) && asked <= today && !Number.isNaN(londonMidnight(asked)) ? asked : today;

  const series = daySeries(db, day);
  const prev = londonDay(londonMidnight(day) - 12 * 3_600_000);
  const next = day < today ? nextLondonDay(day) : null;
  const meta = arrayMeta();
  const geo = (k: 'A' | 'B') => {
    const a = ARRAYS[k]!;
    return { panels: a.panels, orientation: a.orientation, inclination: a.inclination };
  };

  return {
    now,
    day,
    today,
    prev,
    next,
    arrays: {
      A: { ...meta.byKey.A, ...geo('A') },
      B: { ...meta.byKey.B, ...geo('B') },
    },
    series,
    stats: dayStats(db, day, series.points, series.bucketMs),
    // Whole days only: today's unfinished total would read as a bad day.
    yields: dailyYields(db, londonDay(londonMidnight(today) - 12 * 3_600_000), YIELD_DAYS),
    check: mappingCheck(db, now),
  };
};
