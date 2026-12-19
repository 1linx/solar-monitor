import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { requestCommand } from '#lib/server/control.ts';
import { getDb } from '#lib/server/db.ts';
import { getLive } from '#lib/server/live.ts';

export const load: PageServerLoad = () => ({ live: getLive() });

// Form actions: behind the login (hooks.server.ts) and SvelteKit's same-origin check for forms.
export const actions: Actions = {
  chargeStart: async ({ request, getClientAddress }) => {
    const f = await request.formData();
    const r = requestCommand(
      getDb(),
      { action: 'charge_start', minutes: Number(f.get('minutes')), targetSoc: Number(f.get('targetSoc')) },
      getClientAddress(),
    );
    return r.ok ? { queued: r.id } : fail(400, { error: r.error });
  },
  chargeStop: async ({ getClientAddress }) => {
    const r = requestCommand(getDb(), { action: 'charge_stop' }, getClientAddress());
    return r.ok ? { queued: r.id } : fail(400, { error: r.error });
  },
};
