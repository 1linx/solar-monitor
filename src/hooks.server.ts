import { redirect } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { getDb } from '#lib/server/db.ts';
import { startMaintenance, startOctopusSync } from '#lib/server/maintenance.ts';
import { authConfig, isAuthenticated } from '#lib/server/session.ts';

// Open the database (and apply migrations) at startup rather than on the first request.
getDb();
startMaintenance();
startOctopusSync();
if (!authConfig()) {
  console.error(
    'AUTH NOT CONFIGURED: APP_PASSWORD_HASH, SESSION_SECRET (32+ chars) and TOTP_SECRET are required. Serving no data until they are set.',
  );
}

/** Reachable without a session. /api/ingest has its own bearer-token check. */
const PUBLIC_PATHS = new Set(['/login', '/healthz', '/api/ingest', '/manifest.webmanifest', '/service-worker.js', '/favicon.svg']);
const PUBLIC_PREFIXES = ['/icons/', '/_app/'];

export const handle: Handle = async ({ event, resolve }) => {
  const path = event.url.pathname;
  const isPublic = PUBLIC_PATHS.has(path) || PUBLIC_PREFIXES.some((p) => path.startsWith(p));

  if (!isPublic) {
    // Fail closed: never serve data if login isn't fully configured.
    if (!authConfig()) {
      return new Response('Login is not configured. See DEPLOY.md (APP_PASSWORD_HASH, SESSION_SECRET, TOTP_SECRET).', {
        status: 503,
      });
    }
    if (!isAuthenticated(event.cookies, event.url)) {
      if (path.startsWith('/api/')) return new Response('Unauthorised', { status: 401 });
      redirect(303, `/login?next=${encodeURIComponent(path + event.url.search)}`);
    }
  }

  const response = await resolve(event);
  const h = response.headers;
  h.set('x-frame-options', 'DENY');
  h.set('x-content-type-options', 'nosniff');
  h.set('referrer-policy', 'same-origin');
  h.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  h.set('cross-origin-opener-policy', 'same-origin');
  if (event.url.protocol === 'https:') h.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  // Logged-in pages carry live data: keep them out of shared/proxy caches.
  // The live stream also gets no-transform, so proxies don't compress (and buffer) it.
  const isStream = h.get('content-type')?.startsWith('text/event-stream');
  if (!isPublic) h.set('cache-control', isStream ? 'private, no-store, no-transform' : 'private, no-store');
  return response;
};
