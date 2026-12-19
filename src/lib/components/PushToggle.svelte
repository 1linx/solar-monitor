<script lang="ts">
  import { onMount } from 'svelte';

  /**
   * Turn push notifications on or off for this device. On iPhone and iPad, web notifications
   * only work in the app added to the Home Screen, and permission must be asked from a tap.
   */
  let { publicKey, devices }: { publicKey: string | null; devices: { label: string | null }[] } = $props();

  type State = 'checking' | 'unsupported' | 'ios-install' | 'off' | 'on' | 'blocked' | 'server-off';
  let status = $state<State>('checking');
  let busy = $state(false);
  let note = $state<string | null>(null);
  let error = $state<string | null>(null);
  let sub: PushSubscription | null = null;

  const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

  function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
    const b64 = (b64url + '='.repeat((4 - (b64url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(b64);
    const out = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function post(method: 'POST' | 'DELETE', body: unknown, path = '/api/push') {
    const res = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
  }

  onMount(async () => {
    if (!publicKey) return void (status = 'server-off');
    const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    if (!supported) return void (status = isIOS() && !standalone() ? 'ios-install' : 'unsupported');
    if (Notification.permission === 'denied') return void (status = 'blocked');
    try {
      const reg = await navigator.serviceWorker.ready;
      sub = await reg.pushManager.getSubscription();
      if (sub) {
        // Keep the server in step (it may have dropped this device, or the key may have changed).
        const same = sub.options.applicationServerKey && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey))) === btoa(String.fromCharCode(...keyBytes(publicKey)));
        if (!same) {
          await sub.unsubscribe();
          sub = null;
        } else await post('POST', { subscription: sub.toJSON() });
      }
      status = sub ? 'on' : 'off';
    } catch (e) {
      status = sub ? 'on' : 'off';
      error = (e as Error).message;
    }
  });

  async function turnOn() {
    busy = true;
    error = note = null;
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        status = perm === 'denied' ? 'blocked' : 'off';
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey!) });
      await post('POST', { subscription: sub.toJSON() });
      status = 'on';
      note = 'On. Use “Send a test” to check it arrives.';
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }

  async function turnOff() {
    busy = true;
    error = note = null;
    try {
      if (sub) {
        await post('DELETE', { endpoint: sub.endpoint }).catch(() => {});
        await sub.unsubscribe();
      }
      sub = null;
      status = 'off';
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }

  async function test() {
    if (!sub) return;
    busy = true;
    error = note = null;
    try {
      await post('POST', { endpoint: sub.endpoint }, '/api/push/test');
      note = 'Sent. It should arrive within a few seconds.';
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }
</script>

<div class="push">
  <div class="row">
    <div class="txt">
      <strong>Notifications</strong>
      <span class="meta">
        {#if status === 'checking'}Checking this device…
        {:else if status === 'on'}On for this device. You’ll hear when a new event is scheduled.
        {:else if status === 'off'}Get a notification when a new event appears and is scheduled.
        {:else if status === 'blocked'}Blocked for this site. Allow notifications in the browser or phone settings, then reload.
        {:else if status === 'ios-install'}On iPhone, add this app to your Home Screen (Share → Add to Home Screen), then open it from there to turn these on.
        {:else if status === 'server-off'}Not set up on the server yet (VAPID keys, see DEPLOY.md).
        {:else}This browser can’t receive web notifications.{/if}
      </span>
    </div>
    <div class="btns">
      {#if status === 'off'}
        <button class="primary small" onclick={turnOn} disabled={busy}>Turn on</button>
      {:else if status === 'on'}
        <button class="ghost small" onclick={test} disabled={busy}>Send a test</button>
        <button class="ghost small" onclick={turnOff} disabled={busy}>Turn off</button>
      {/if}
    </div>
  </div>
  {#if note}<p class="fine" role="status">{note}</p>{/if}
  {#if error}<p class="fine err" role="alert">{error}</p>{/if}
  {#if devices.length && status !== 'server-off'}
    <p class="fine">Signed up: {devices.map((d) => d.label ?? 'device').join(', ')}</p>
  {/if}
</div>

<style>
  .push {
    margin-top: 14px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }
  .row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .txt {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 14px;
    flex: 1 1 220px;
  }
  .meta {
    font-size: 12.5px;
    color: var(--text-secondary);
    line-height: 1.45;
  }
  .btns {
    display: flex;
    gap: 8px;
  }
  .fine {
    font-size: 12.5px;
    color: var(--text-secondary);
    margin: 8px 0 0;
    line-height: 1.45;
  }
  .err {
    color: var(--text-primary);
  }
  .err::before {
    content: '⚠ ';
  }
  button {
    font: inherit;
    font-size: 13px;
    border-radius: 8px;
    padding: 6px 12px;
    cursor: pointer;
    border: 1px solid var(--border);
    min-height: 34px;
  }
  button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .primary {
    background: var(--text-primary);
    color: var(--surface-1);
    border-color: var(--text-primary);
    font-weight: 600;
  }
  .ghost {
    background: transparent;
    color: var(--text-primary);
  }
</style>
