/// <reference lib="webworker" />
/**
 * Service worker: makes the app installable and quick to open.
 *
 * - Build assets (hashed, immutable) and static files: cache-first, precached on install.
 * - Pages: network-first; the last good copy is kept so the app still opens offline,
 *   showing the last reading it saw (the page's own "Stale" badge then says how old it is).
 * - /api/* (the live stream, ingest), /login and /logout are never cached.
 */
import { self } from '$app/service-worker';
import { assets, immutable } from '$app/manifest';
import { version } from '$app/env';

const CACHE = `solar-${version}`;
const PRECACHE = [...immutable, ...assets].map((f) => f.path);
const NEVER_CACHE = ['/api/', '/login', '/logout', '/healthz'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (NEVER_CACHE.some((p) => url.pathname.startsWith(p))) return;

  if (PRECACHE.includes(url.pathname)) {
    event.respondWith(caches.match(req).then((hit) => hit ?? fetch(req)));
    return;
  }

  if (req.mode === 'navigate' || url.pathname.endsWith('/__data.json')) {
    event.respondWith(networkFirst(req));
  }
});

async function networkFirst(req: Request): Promise<Response> {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    // only keep real pages: not redirects to /login, not errors
    if (res.ok && res.type === 'basic' && !res.redirected) await cache.put(req, res.clone());
    return res;
  } catch {
    const hit = (await cache.match(req)) ?? (await cache.match('/'));
    return (
      hit ??
      new Response('<!doctype html><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;background:#191919;color:#efefef;padding:2rem">Offline, and no saved copy yet.</body>', {
        status: 503,
        headers: { 'content-type': 'text/html' },
      })
    );
  }
}
