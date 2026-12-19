import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '#lib/server/db.ts';
import { hasSubscription, sendPush } from '#lib/server/push.ts';

let lastTest = 0;

/** Send a test notification to the device asking (only that one). Once every 10 seconds at most. */
export const POST: RequestHandler = async ({ request, url }) => {
  if (request.headers.get('origin') !== url.origin) return json({ error: 'Cross-site request refused.' }, { status: 403 });
  const body = (await request.json().catch(() => null)) as { endpoint?: unknown } | null;
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint : '';
  const db = getDb();
  if (!hasSubscription(db, endpoint)) return json({ error: 'This device isn’t signed up for notifications.' }, { status: 404 });
  if (Date.now() - lastTest < 10_000) return json({ error: 'Wait a few seconds between tests.' }, { status: 429 });
  lastTest = Date.now();
  const r = await sendPush(
    db,
    { title: 'Solar Monitor', body: 'Test notification: this device will hear about new Octoplus events.', url: '/octopus', tag: 'test' },
    { only: endpoint, ttlSeconds: 300 },
  );
  if (r.sent) return json({ ok: true });
  const err = db.prepare('SELECT last_error FROM push_subscriptions WHERE endpoint = ?').pluck().get(endpoint) as string | undefined;
  return json({ error: r.removed ? 'The push service says this device is no longer signed up. Turn notifications on again.' : `Sending failed: ${err ?? 'unknown error'}` }, { status: 502 });
};
