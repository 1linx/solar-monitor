<script lang="ts">
  import PushToggle from '#lib/components/PushToggle.svelte';
  import { fmtAgo } from '#lib/format.ts';

  let { data } = $props();

  async function signOut(e: SubmitEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    try {
      if ('caches' in window) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
    } finally {
      form.submit();
    }
  }
</script>

<svelte:head><title>Settings · Solar</title></svelte:head>

<header>
  <h1>Settings</h1>
</header>

<section class="card" aria-labelledby="n-h">
  <h2 id="n-h">Notifications</h2>
  <p class="fine">Turned on per device. You’ll hear when:</p>
  <ul class="list">
    <li>a Saving Session is announced: it’s joined automatically and the battery charged beforehand; then a reminder to use less 15 minutes before it starts</li>
    <li>a booked Happy Hour, Power Up or free electricity session is added to the schedule, or couldn’t be</li>
    <li>a booking is cancelled or moved</li>
    <li>a weekend’s Happy Hour slots come out, with the ones worth booking</li>
    <li>the site loses touch with Octopus for more than two hours, and when it’s back</li>
  </ul>
  <PushToggle publicKey={data.push.publicKey} />
  {#if data.push.devices.length}
    <table>
      <caption class="sr">Devices signed up for notifications</caption>
      <thead><tr><th scope="col">Device</th><th scope="col">Signed up</th><th scope="col">Last delivered</th></tr></thead>
      <tbody>
        {#each data.push.devices as d, i (i)}
          <tr>
            <td>{d.label ?? 'Device'}</td>
            <td>{fmtAgo(Date.now() - d.createdAt)}</td>
            <td>{d.lastError ? `Failing: ${d.lastError}` : d.lastOkAt ? fmtAgo(Date.now() - d.lastOkAt) : 'Not yet'}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</section>

<section class="card" aria-labelledby="a-h">
  <h2 id="a-h">Signing in</h2>
  <p class="fine">Stays signed in for {data.sessionDays} days, then asks for your password and a code again. Signing out also deletes the offline copy.</p>
  <form method="POST" action="/logout" onsubmit={signOut}>
    <button type="submit">Sign out</button>
  </form>
</section>

<style>
  h1 {
    font-size: 24px;
    font-weight: 650;
    margin: 0 0 16px;
  }
  .card {
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 16px;
    margin-bottom: 16px;
  }
  h2 {
    font-size: 15px;
    margin: 0;
  }
  .fine {
    font-size: 13px;
    color: var(--text-secondary);
    margin: 6px 0 0;
    line-height: 1.45;
  }
  .list {
    font-size: 13px;
    color: var(--text-secondary);
    margin: 6px 0 0;
    padding-left: 18px;
    line-height: 1.5;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
    margin-top: 12px;
  }
  th {
    text-align: left;
    font-weight: 500;
    color: var(--text-secondary);
    padding: 6px 8px 6px 0;
    border-bottom: 1px solid var(--border);
  }
  td {
    padding: 8px 8px 8px 0;
    border-bottom: 1px solid var(--border);
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
  button {
    font: inherit;
    font-size: 14px;
    margin-top: 12px;
    border-radius: 8px;
    padding: 8px 14px;
    min-height: 38px;
    cursor: pointer;
    background: transparent;
    color: var(--text-primary);
    border: 1px solid var(--border);
  }
</style>
