import type Database from 'better-sqlite3';
import { sendNotification, type PushSubscription, type RequestOptions, type SendResult } from 'web-push';
import { serverConfig } from './config.ts';

/**
 * Web Push: the website sends notifications through the browser maker's push service
 * (Apple, Google, Mozilla, Microsoft), which wakes the phone. Payloads are encrypted to each
 * device's key, so the push service can't read them; the VAPID key pair proves they're from us.
 */

export interface PushMessage {
  title: string;
  body: string;
  /** Page to open when the notification is tapped. */
  url?: string;
  /** Same tag replaces an earlier notification instead of stacking. */
  tag?: string;
}

export type Sender = (sub: PushSubscription, payload: string, options: RequestOptions) => Promise<SendResult>;

export function pushConfig() {
  const { vapidPublicKey: publicKey, vapidPrivateKey: privateKey, vapidSubject: subject } = serverConfig;
  if (!publicKey || !privateKey || !subject || !/^(https:|mailto:)/.test(subject)) return null;
  return { publicKey, privateKey, subject };
}

/** Only real push services: the server POSTs to this URL, so it mustn't be pointed anywhere else. */
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
const B64URL = /^[A-Za-z0-9_-]+=*$/;
const MAX_DEVICES = 10;

export function validateSubscription(x: unknown): PushSubscription | null {
  const s = x as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  if (!s || typeof s.endpoint !== 'string' || s.endpoint.length > 1000) return null;
  let url: URL;
  try {
    url = new URL(s.endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || !PUSH_HOSTS.some((h) => h.test(url.hostname))) return null;
  const { p256dh, auth } = s.keys ?? {};
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null;
  if (!B64URL.test(p256dh) || !B64URL.test(auth) || p256dh.length < 80 || p256dh.length > 100 || auth.length < 16 || auth.length > 32) return null;
  return { endpoint: s.endpoint, keys: { p256dh, auth } };
}

/** "iPhone", "Mac · Safari" etc., so the list of devices means something. */
export function deviceLabel(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return browser && os !== 'iPhone' && os !== 'iPad' ? `${os} · ${browser}` : os;
}

export function saveSubscription(db: Database.Database, sub: PushSubscription, label: string, now = Date.now()) {
  db.transaction(() => {
    db.prepare(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, label, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label`,
    ).run(sub.endpoint, sub.keys.p256dh, sub.keys.auth, label, now);
    // Keep the newest few; old browsers that never unsubscribed fall off the end.
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint NOT IN (SELECT endpoint FROM push_subscriptions ORDER BY created_at DESC LIMIT ?)').run(MAX_DEVICES);
  })();
}

export function removeSubscription(db: Database.Database, endpoint: string) {
  return db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint).changes > 0;
}

export function hasSubscription(db: Database.Database, endpoint: string) {
  return !!db.prepare('SELECT 1 FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
}

export function listDevices(db: Database.Database) {
  return db.prepare('SELECT label, created_at AS createdAt, last_ok_at AS lastOkAt, last_error AS lastError FROM push_subscriptions ORDER BY created_at').all() as {
    label: string | null;
    createdAt: number;
    lastOkAt: number | null;
    lastError: string | null;
  }[];
}

export interface SendSummary {
  sent: number;
  failed: number;
  removed: number;
}

/**
 * Send to every device, or just one (`only`). A device the push service says is gone (404/410)
 * is forgotten; other failures are noted against it and tried again next time.
 */
export async function sendPush(
  db: Database.Database,
  msg: PushMessage,
  opts: { only?: string; ttlSeconds?: number; sender?: Sender; now?: number } = {},
): Promise<SendSummary> {
  const out: SendSummary = { sent: 0, failed: 0, removed: 0 };
  const cfg = pushConfig();
  if (!cfg) return out;
  const send = opts.sender ?? sendNotification;
  const now = opts.now ?? Date.now();
  const rows = (
    opts.only
      ? db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE endpoint = ?').all(opts.only)
      : db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions').all()
  ) as { endpoint: string; p256dh: string; auth: string }[];
  const payload = JSON.stringify({ title: msg.title, body: msg.body, url: msg.url ?? '/', tag: msg.tag });
  const ok = db.prepare('UPDATE push_subscriptions SET last_ok_at = ?, last_error = NULL WHERE endpoint = ?');
  const bad = db.prepare('UPDATE push_subscriptions SET last_error = ? WHERE endpoint = ?');

  for (const r of rows) {
    try {
      await send({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }, payload, {
        TTL: opts.ttlSeconds ?? 12 * 3600,
        urgency: 'normal',
        timeout: 15_000,
        vapidDetails: cfg,
      });
      ok.run(now, r.endpoint);
      out.sent++;
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        removeSubscription(db, r.endpoint);
        out.removed++;
      } else {
        bad.run(`${status ? `HTTP ${status}: ` : ''}${(e as Error).message}`.slice(0, 300), r.endpoint);
        out.failed++;
      }
    }
  }
  return out;
}
