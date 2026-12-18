import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { clearFailures, loginBlocked, recordFailure } from '#lib/server/auth.ts';
import { authConfig, checkCredentials, isAuthenticated, startSession } from '#lib/server/session.ts';

/** Only allow same-site relative redirects after login. */
function safeNext(v: string | null): string {
  return v && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') ? v : '/';
}

export const load: PageServerLoad = ({ cookies, url }) => {
  if (isAuthenticated(cookies, url)) redirect(303, safeNext(url.searchParams.get('next')));
  return { configured: authConfig() !== null };
};

export const actions: Actions = {
  default: async ({ request, cookies, url, getClientAddress }) => {
    if (!authConfig()) return fail(503, { error: 'Login is not configured on the server.' });

    const ip = getClientAddress();
    const wait = loginBlocked(ip);
    if (wait) return fail(429, { error: `Too many attempts. Try again in ${wait} min.` });

    const form = await request.formData();
    const password = String(form.get('password') ?? '');
    const code = String(form.get('code') ?? '');
    if (!checkCredentials(password, code)) {
      recordFailure(ip);
      return fail(400, { error: 'Wrong password or code.' });
    }

    clearFailures(ip);
    startSession(cookies, url);
    redirect(303, safeNext(url.searchParams.get('next')));
  },
};
