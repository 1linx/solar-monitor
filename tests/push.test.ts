import Database from 'better-sqlite3';
import { createECDH, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
// @ts-expect-error untyped; web-push's own encryption dependency, used here as the "phone"
import ece from 'http_ece';
import { migrate } from '../collector/db.ts';
import { londonTime } from '../src/lib/london.ts';

// Made-up keys and endpoints: tests never talk to a push service.
const VAPID = generateVAPIDKeys();
const NOW = londonTime('2026-06-01', '09:00');

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  migrate(db, join(import.meta.dirname, '..', 'migrations'));
  vi.stubEnv('VAPID_PUBLIC_KEY', VAPID.publicKey);
  vi.stubEnv('VAPID_PRIVATE_KEY', VAPID.privateKey);
  vi.stubEnv('VAPID_SUBJECT', 'https://solar.example.test');
  vi.resetModules();
});
afterEach(() => vi.unstubAllEnvs());

const load = async () => ({ ...(await import('../src/lib/server/push.ts')), ...(await import('../src/lib/server/octoplus-auto.ts')) });

/** A device: its key pair and auth secret, as a browser would make them. */
function device(host = 'web.push.apple.com') {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    ecdh,
    auth,
    sub: { endpoint: `https://${host}/${randomBytes(12).toString('base64url')}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } },
  };
}

function addOctoEvent(code: string, campaign: string, day: string, time: string, minutes: number) {
  const start = londonTime(day, time);
  db.prepare('INSERT INTO octopus_events (code, campaign, name, start_at, end_at, participant, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?)').run(
    code,
    campaign,
    'Free Electricity',
    start,
    start + minutes * 60_000,
    NOW,
  );
}

describe('subscriptions', () => {
  it('accepts real push services only', async () => {
    const { validateSubscription } = await load();
    expect(validateSubscription(device().sub)).not.toBeNull();
    expect(validateSubscription(device('fcm.googleapis.com').sub)).not.toBeNull();
    expect(validateSubscription(device('updates.push.services.mozilla.com').sub)).not.toBeNull();
    expect(validateSubscription(device('evil.example.com').sub)).toBeNull();
    expect(validateSubscription(device('push.apple.com.evil.com').sub)).toBeNull();
    expect(validateSubscription({ ...device().sub, endpoint: 'http://web.push.apple.com/x' })).toBeNull();
    expect(validateSubscription({ ...device().sub, endpoint: 'https://web.push.apple.com:8443/x' })).toBeNull();
    expect(validateSubscription({ ...device().sub, keys: { p256dh: 'short', auth: 'x' } })).toBeNull();
    expect(validateSubscription(null)).toBeNull();
  });

  it('labels devices and keeps at most ten', async () => {
    const { deviceLabel, saveSubscription, listDevices } = await load();
    expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1')).toBe('iPhone');
    expect(deviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36')).toBe('Mac · Chrome');
    for (let i = 0; i < 12; i++) saveSubscription(db, device().sub, `d${i}`, NOW + i);
    const list = listDevices(db);
    expect(list).toHaveLength(10);
    expect(list[0]!.label).toBe('d2');
  });
});

describe('sending', () => {
  it('encrypts to the device so only it can read the message', async () => {
    const d = device();
    const details = generateRequestDetails(d.sub, JSON.stringify({ title: 'Hi', body: 'there' }), {
      TTL: 60,
      vapidDetails: { subject: 'https://solar.example.test', ...VAPID },
    });
    expect(details.headers['Content-Encoding']).toBe('aes128gcm');
    expect(String(details.headers.Authorization)).toMatch(/^vapid t=.+, k=/);
    const plain = ece.decrypt(details.body, { version: 'aes128gcm', privateKey: d.ecdh, authSecret: d.auth.toString('base64url') });
    expect(JSON.parse(plain.toString())).toEqual({ title: 'Hi', body: 'there' });
  });

  it('forgets devices the push service says are gone, and notes other failures', async () => {
    const { saveSubscription, sendPush, listDevices } = await load();
    const ok = device(), gone = device(), flaky = device();
    for (const [d, l] of [[ok, 'ok'], [gone, 'gone'], [flaky, 'flaky']] as const) saveSubscription(db, d.sub, l, NOW);
    const sent: string[] = [];
    const sender = vi.fn(async (sub: { endpoint: string }, payload: string) => {
      sent.push(payload);
      if (sub.endpoint === gone.sub.endpoint) throw Object.assign(new Error('Gone'), { statusCode: 410 });
      if (sub.endpoint === flaky.sub.endpoint) throw Object.assign(new Error('Server error'), { statusCode: 500 });
      return { statusCode: 201, body: '', headers: {} };
    });
    const r = await sendPush(db, { title: 'T', body: 'B', url: '/x', tag: 't' }, { sender, now: NOW });
    expect(r).toEqual({ sent: 1, failed: 1, removed: 1 });
    expect(JSON.parse(sent[0]!)).toEqual({ title: 'T', body: 'B', url: '/x', tag: 't' });
    const left = Object.fromEntries(listDevices(db).map((x) => [x.label, x]));
    expect(Object.keys(left).sort()).toEqual(['flaky', 'ok']);
    expect(left.ok!.lastOkAt).toBe(NOW);
    expect(left.flaky!.lastError).toBe('HTTP 500: Server error');
  });

  it('does nothing without VAPID keys', async () => {
    vi.stubEnv('VAPID_PRIVATE_KEY', '');
    vi.resetModules();
    const { saveSubscription, sendPush, pushConfig } = await load();
    saveSubscription(db, device().sub, 'x', NOW);
    const sender = vi.fn();
    expect(pushConfig()).toBeNull();
    expect(await sendPush(db, { title: 'T', body: 'B' }, { sender })).toEqual({ sent: 0, failed: 0, removed: 0 });
    expect(sender).not.toHaveBeenCalled();
  });
});

describe('new Octoplus events', () => {
  it('adds each new future event to the schedule once', async () => {
    const { handleNewEvents } = await load();
    addOctoEvent('OLD', 'free_electricity', '2025-10-01', '13:00', 60);
    addOctoEvent('E1', 'free_electricity', '2026-06-02', '13:00', 60);
    const h = handleNewEvents(db, NOW);
    expect(h).toEqual([expect.objectContaining({ code: 'E1', result: 'scheduled', message: 'charging 13:01–13:59' })]);
    const s = db.prepare('SELECT kind, status, charge_start, charge_end FROM schedule').all();
    expect(s).toEqual([{ kind: 'free', status: 'scheduled', charge_start: londonTime('2026-06-02', '13:01'), charge_end: londonTime('2026-06-02', '13:59') }]);
    expect(db.prepare("SELECT auto_result FROM octopus_events WHERE code = 'OLD'").pluck().get()).toBe('past');
    // Seen again on the next sync: nothing new.
    expect(handleNewEvents(db, NOW + 1_800_000)).toEqual([]);
  });

  it('respects removal, notices ones already added by hand, and explains what it can’t do', async () => {
    const { handleNewEvents } = await load();
    const { addEvent, cancelEvent } = await import('../src/lib/server/schedule.ts');
    addOctoEvent('E1', 'free_electricity', '2026-06-02', '13:00', 60);
    handleNewEvents(db, NOW);
    cancelEvent(db, db.prepare('SELECT id FROM schedule').pluck().get() as number, NOW);
    expect(handleNewEvents(db, NOW)).toEqual([]);
    expect(db.prepare("SELECT count(*) FROM schedule WHERE status = 'scheduled'").pluck().get()).toBe(0);

    addEvent(db, { kind: 'free', day: '2026-06-03', time: '12:00', minutes: 120 }, NOW);
    addOctoEvent('E2', 'free_electricity', '2026-06-03', '12:00', 120);
    addOctoEvent('E3', 'free_electricity', '2026-06-04', '12:00', 300);
    addOctoEvent('E5', 'free_electricity', '2026-06-05', '12:00', 45);
    addOctoEvent('E4', 'free_electricity', '2026-06-03', '13:00', 60); // overlaps E2
    const h = Object.fromEntries(handleNewEvents(db, NOW).map((x) => [x.code, x]));
    expect(h.E2).toMatchObject({ result: 'already', message: 'charging 12:01–13:59' });
    expect(h.E3).toMatchObject({ result: 'failed', message: expect.stringContaining('300 minutes') });
    expect(h.E5).toMatchObject({ result: 'scheduled', message: 'charging 12:01–12:44' });
    expect(h.E4).toMatchObject({ result: 'failed', message: expect.stringContaining('overlaps') });
  });

  it('charges before a Saving Session rather than during', async () => {
    const { handleNewEvents } = await load();
    addOctoEvent('S1', 'saving_sessions', '2026-06-02', '17:30', 60);
    expect(handleNewEvents(db, NOW)[0]).toMatchObject({ result: 'scheduled', message: 'charging 15:00–17:29' });
    expect(db.prepare('SELECT kind FROM schedule').pluck().get()).toBe('low');
  });

  it('sends one notification per new event, kept until it starts', async () => {
    const { handleNewEvents, notifyEvents, saveSubscription } = await load();
    saveSubscription(db, device().sub, 'phone', NOW);
    addOctoEvent('E1', 'free_electricity', '2026-06-02', '13:00', 60);
    const calls: { payload: string; ttl: number | undefined }[] = [];
    const sender = vi.fn(async (_s: unknown, payload: string, o: { TTL?: number }) => {
      calls.push({ payload, ttl: o.TTL });
      return { statusCode: 201, body: '', headers: {} };
    });
    await notifyEvents(db, handleNewEvents(db, NOW), NOW, sender);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.payload)).toEqual({
      title: 'Free electricity: Tue 2 Jun, 13:00–14:00',
      body: 'Added to your schedule, charging 13:01–13:59. Control is switched off on the collector, so it won’t run until that’s on.',
      url: '/schedule',
      tag: 'event-E1',
    });
    expect(calls[0]!.ttl).toBe(86_400);
  });
});
