import { getDb } from './db.ts';
import { prune, retentionFromEnv, rollup } from './rollup.ts';
import { serverConfig } from './config.ts';
import { remindSessions } from './octoplus-auto.ts';
import { OctopusClient, syncOctoplusQuick, syncOctopus } from './octopus.ts';

const ROLLUP_EVERY_MS = 5 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;

const OCTOPUS_EVERY_MS = 30 * 60_000;

const QUICK_EVERY_MS = 10 * 60_000;
const g = globalThis as typeof globalThis & { __solarMaintenance?: boolean; __solarOctopus?: boolean };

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

/** Sync Octopus (meter data, prices, events) every 30 minutes when OCTOPUS_API_KEY is set. */
export function startOctopusSync() {
  if (g.__solarOctopus || !serverConfig.octopusApiKey) return;
  g.__solarOctopus = true;
  const client = new OctopusClient(serverConfig.octopusApiKey);
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const r = await syncOctopus(getDb(), client);
      if (!r.ok) console.warn(`octopus: sync problem: ${r.error}`);
      else if (r.halfhours) console.log(`octopus: ${r.halfhours} new half-hour reading(s)`);
    } catch (e) {
      console.error('octopus: sync failed:', e);
    } finally {
      running = false;
    }
  };
  // Saving Sessions are often announced on the day: check those every 10 minutes between full syncs.
  const quick = async () => {
    if (running) return;
    running = true;
    try {
      await syncOctoplusQuick(getDb(), client);
    } catch (e) {
      console.error('octopus: quick sync failed:', e);
    } finally {
      running = false;
    }
  };
  const remind = () => remindSessions(getDb()).catch((e) => console.error('octopus: reminder failed:', e));
  console.log('octopus: full sync every 30 min, Octoplus sessions every 10 min');
  setTimeout(run, 15_000).unref();
  setInterval(run, OCTOPUS_EVERY_MS).unref();
  setTimeout(() => setInterval(quick, QUICK_EVERY_MS).unref(), 5 * 60_000).unref();
  setInterval(remind, 60_000).unref();
}
