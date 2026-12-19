import { getDb } from './db.ts';
import { prune, retentionFromEnv, rollup } from './rollup.ts';

const ROLLUP_EVERY_MS = 5 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;

const g = globalThis as typeof globalThis & { __solarMaintenance?: boolean };

/** Start the rollup (every 5 min) and retention (hourly) timers. Safe to call more than once. */
export function startMaintenance() {
  if (g.__solarMaintenance) return; // dev server reloads would otherwise stack timers
  g.__solarMaintenance = true;

  const retention = retentionFromEnv();
  console.log(
    `maintenance: raw ${retention.rawDays} d, 5-min ${retention.fiveMinDays} d, hourly ${retention.hourlyDays || '∞'} d, daily ∞`,
  );

  let lastPrune = 0;
  const run = () => {
    try {
      const db = getDb();
      const r = rollup(db);
      if (r.from !== null && Date.now() - r.from > 3_600_000) {
        console.log(`maintenance: rebuilt summaries from ${new Date(r.from).toISOString()} (${r.days} day(s))`);
      }
      if (Date.now() - lastPrune >= PRUNE_EVERY_MS) {
        const p = prune(db, retention);
        if (!p.skipped) lastPrune = Date.now();
        if (p.raw || p.fiveMin || p.hourly) {
          console.log(`maintenance: deleted ${p.raw} raw, ${p.fiveMin} 5-min, ${p.hourly} hourly row(s) past retention`);
        }
      }
    } catch (e) {
      console.error('maintenance failed:', e);
    }
  };

  setTimeout(run, 10_000).unref();
  setInterval(run, ROLLUP_EVERY_MS).unref();
}
