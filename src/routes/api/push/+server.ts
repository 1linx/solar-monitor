import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db.ts';
import { deviceLabel, hasSubscription, pushConfig, removeSubscription, saveSubscription, validateSubscription } from '#lib/server/push.ts';

/**
 * Turn push notifications on or off for this device. Behind the login (hooks.server.ts);
 * the session cookie is SameSite=Strict, and cross-site requests are refused here too.
 *   POST   { subscription }   remember this device (also used to re-sync on every visit)
 *   DELETE { endpoint }       forget it
 */

const sameOrigin = (request: Request, url: URL) => request.headers.get('origin') === url.origin;

export const POST: RequestHandler = async ({ request, url }) => {
  if (!sameOrigin(request, url)) return json({ error: 'Cross-site request refused.' }, { status: 403 });
  if (!pushConfig()) return json({ error: 'Notifications are not set up on the server (VAPID keys).' }, { status: 503 });
  const body = (await request.json().catch(() => null)) as { subscription?: unknown } | null;
  const sub = validateSubscription(body?.subscription);
  if (!sub) return json({ error: 'That isn’t a push subscription this site accepts.' }, { status: 400 });
  saveSubscription(getDb(), sub, deviceLabel(request.headers.get('user-agent')));
  return json({ ok: true });
};

export const DELETE: RequestHandler = async ({ request, url }) => {
  if (!sameOrigin(request, url)) return json({ error: 'Cross-site request refused.' }, { status: 403 });
  const body = (await request.json().catch(() => null)) as { endpoint?: unknown } | null;
  if (typeof body?.endpoint !== 'string') return json({ error: 'No endpoint given.' }, { status: 400 });
  removeSubscription(getDb(), body.endpoint);
  return json({ ok: true });
};

/** GET ?endpoint=… → whether the server still has this device (it may have been dropped). */
export const GET: RequestHandler = ({ url }) => {
  const endpoint = url.searchParams.get('endpoint') ?? '';
  return json({ known: endpoint ? hasSubscription(getDb(), endpoint) : false });
};
