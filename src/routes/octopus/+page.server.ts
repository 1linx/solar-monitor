import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { getDb } from '#lib/server/db.ts';
import { serverConfig } from '#lib/server/config.ts';
import { eventToSchedule } from '#lib/server/octoplus-auto.ts';
import { octopusView } from '#lib/server/octopus-view.ts';
import { OctopusClient, getState, syncOctopus } from '#lib/server/octopus.ts';
import { happyHours } from '#lib/server/happy-hours.ts';
import { healthProblems } from '#lib/server/octopus-health.ts';
import { listDevices, pushConfig } from '#lib/server/push.ts';
import { addEvent } from '#lib/server/schedule.ts';

export const load: PageServerLoad = () => {
  const db = getDb();
  const writes = db.prepare("SELECT value FROM collector_state WHERE key = 'writes_enabled'").pluck().get() as string | undefined;
  const push = pushConfig();
  return {
    now: Date.now(),
    hasKey: !!serverConfig.octopusApiKey,
    writesEnabled: writes === 'true',
    push: { publicKey: push?.publicKey ?? null, devices: listDevices(db) },
    happy: happyHours(db),
    problems: healthProblems(db),
    ...octopusView(db),
  };
};

// Behind the login (hooks.server.ts) and SvelteKit's same-origin check for form posts.
export const actions: Actions = {
  schedule: async ({ request }) => {
    const code = String((await request.formData()).get('code') ?? '');
    const db = getDb();
    const ev = db.prepare('SELECT start_at, end_at, campaign FROM octopus_events WHERE code = ?').get(code) as
      | { start_at: number; end_at: number; campaign: string }
      | undefined;
    if (!ev) return fail(400, { error: 'That event is no longer listed.' });
    const r = addEvent(db, eventToSchedule({ startAt: ev.start_at, endAt: ev.end_at, campaign: ev.campaign }));
    return r.ok ? { scheduled: code } : fail(400, { error: r.error });
  },
  sync: async () => {
    if (!serverConfig.octopusApiKey) return fail(400, { error: 'OCTOPUS_API_KEY is not set on the server.' });
    const db = getDb();
    const last = getState<{ at: number }>(db, 'sync')?.value.at ?? 0;
    if (Date.now() - last < 60_000) return fail(429, { error: 'Synced less than a minute ago.' });
    const r = await syncOctopus(db, new OctopusClient(serverConfig.octopusApiKey));
    return r.ok ? { synced: true } : fail(502, { error: r.error ?? 'Sync failed.' });
  },
};
