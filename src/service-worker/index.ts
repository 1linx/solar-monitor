/// <reference lib="webworker" />
/**
 * Service worker: makes the app installable and quick to open.
 *
 * - Build assets (hashed, immutable) and static files: cache-first, precached on install.
 * - Pages: network-first; the last good copy is kept so the app still opens offline,
 *   showing the last reading it saw (the page's own "Stale" badge then says how old it is).
 * - /api/* (the live stream, ingest), /login and /logout are never cached.
 * - Push: shows notifications the website sends (new Octoplus events); tapping one opens the page.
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

self.addEventListener('push', (event) => {
  let msg: { title?: string; body?: string; url?: string; tag?: string } = {};
  try {
    msg = event.data?.json() ?? {};
  } catch {
    msg = { body: event.data?.text() };
  }
  event.waitUntil(
    self.registration.showNotification(msg.title || 'Solar Monitor', {
      body: msg.body ?? '',
      tag: msg.tag,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png', // white-on-transparent: Android uses only its shape
      data: { url: msg.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = (event.notification.data as { url?: string } | null)?.url ?? '/';
  const target = new URL(path, self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (wins) => {
      const win = wins.find((w) => new URL(w.url).origin === self.location.origin);
      if (win) {
        await win.focus();
        return win.navigate(target.href);
      }
      return self.clients.openWindow(target.href);
    }),
  );
});

// The browser rotated this device's push address: sign up again with the same key and tell the server.
self.addEventListener('pushsubscriptionchange', (event) => {
  const e = event as Event & { oldSubscription?: PushSubscription | null; waitUntil(p: Promise<unknown>): void };
  const key = e.oldSubscription?.options.applicationServerKey;
  if (!key) return;
  e.waitUntil(
    self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).then((sub) =>
      fetch('/api/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subscription: sub.toJSON() }) }),
    ),
  );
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
