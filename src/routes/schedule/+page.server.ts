import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { getDb } from '#lib/server/db.ts';
import { addEvent, cancelEvent, listSchedule } from '#lib/server/schedule.ts';

export const load: PageServerLoad = () => {
  const db = getDb();
  const writes = db.prepare("SELECT value FROM collector_state WHERE key = 'writes_enabled'").pluck().get() as string | undefined;
  return { now: Date.now(), writesEnabled: writes === 'true', ...listSchedule(db) };
};

// Behind the login (hooks.server.ts) and SvelteKit's same-origin check for form posts.
export const actions: Actions = {
  add: async ({ request }) => {
    const f = await request.formData();
    const input = {
      kind: String(f.get('kind') ?? ''),
      day: String(f.get('day') ?? ''),
      time: String(f.get('time') ?? ''),
      minutes: Number(f.get('minutes')),
    };
    const r = addEvent(getDb(), input);
    return r.ok ? { added: r.id } : fail(400, { error: r.error, input });
  },
  cancel: async ({ request }) => {
    const f = await request.formData();
    const r = cancelEvent(getDb(), Number(f.get('id')));
    return r.ok ? { cancelled: r.id } : fail(400, { error: r.error });
  },
};
