import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { endSession } from '#lib/server/session.ts';

// The offline copy of the dashboard is wiped client-side before this form posts (see +layout.svelte).
// Not using a Clear-Site-Data header: Chrome stalls the navigation while it runs, and sign-out hangs.
export const POST: RequestHandler = ({ cookies, url }) => {
  endSession(cookies, url);
  redirect(303, '/login');
};
