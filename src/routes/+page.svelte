<script lang="ts">
  import { onMount } from 'svelte';
  import GridCharge from '#lib/components/GridCharge.svelte';
  import PowerFlow from '#lib/components/PowerFlow.svelte';
  import { fmtAgo, fmtKwh, fmtW } from '#lib/format.ts';
  import type { LivePayload } from '#lib/types.ts';

  let { data, form } = $props();

  // svelte-ignore state_referenced_locally
  let live = $state<LivePayload>(data.live);
  // server clock minus client clock, so "updated Xs ago" is right even if the phone's clock is off
  // svelte-ignore state_referenced_locally
  let skew = $state(data.live.now - Date.now());
  let clock = $state(Date.now());
  let streamOk = $state(true);

  const STALE_MS = 35_000; // > 3 missed polls at 10 s

  /** The server sends something at least every 15 s, so silence longer than this means the stream is stuck. */
  const STREAM_QUIET_MS = 20_000;
  const STREAM_REOPEN_MS = 40_000;

  onMount(() => {
    let es: EventSource | null = null;
    let lastStreamMsg = Date.now();
    let openedAt = 0;

    const apply = (p: LivePayload) => {
      live = p;
      skew = p.now - Date.now();
      streamOk = true;
    };

    // The live stream. Phones drop it when the app is in the background and some proxies buffer it,
    // so it's backed by a plain fetch and reopened when it goes quiet.
    const open = () => {
      es?.close();
      openedAt = lastStreamMsg = Date.now();
      es = new EventSource('/api/live');
      es.onmessage = (e) => {
        lastStreamMsg = Date.now();
        apply(JSON.parse(e.data) as LivePayload);
      };
      es.onerror = () => (streamOk = false); // EventSource retries by itself; the watchdog covers the rest
    };

    let fetching = false;
    const fetchNow = async () => {
      if (fetching) return;
      fetching = true;
      try {
        const r = await fetch('/api/live?once=1', { cache: 'no-store' });
        if (r.status === 401) location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
        else if (r.ok) apply((await r.json()) as LivePayload);
      } catch {
        streamOk = false;
      } finally {
        fetching = false;
      }
    };

    const watchdog = setInterval(() => {
      if (document.hidden) return;
      const quiet = Date.now() - lastStreamMsg;
      if (quiet > STREAM_QUIET_MS) void fetchNow(); // poll every 10 s while the stream is stuck
      if (quiet > STREAM_REOPEN_MS && Date.now() - openedAt > STREAM_REOPEN_MS) open();
    }, 10_000);

    // Back from the background, a sleeping laptop or a dropped connection: refresh straight away.
    const wake = () => {
      if (document.hidden) return;
      void fetchNow();
      if (Date.now() - lastStreamMsg > STREAM_QUIET_MS) open();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    window.addEventListener('pageshow', wake);

    open();
    const t = setInterval(() => (clock = Date.now()), 1000);
    return () => {
      es?.close();
      clearInterval(watchdog);
      clearInterval(t);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('pageshow', wake);
    };
  });

  let s = $derived(live.snapshot);
  let age = $derived(s ? clock + skew - s.ts : Infinity);

  type Health = { level: 'good' | 'warning' | 'critical'; label: string; detail: string };
  let health = $derived.by((): Health => {
    if (!s) return { level: 'critical', label: 'No data', detail: live.error ?? 'The collector has not written any readings yet.' };
    if (!streamOk) return { level: 'warning', label: 'Reconnecting', detail: 'Lost the live stream to this page; retrying.' };
    const c = live.collector;
    if (age > STALE_MS) {
      const sinceIngest = c.lastIngest ? clock + skew - c.lastIngest : Infinity;
      const why =
        sinceIngest > 90_000
          ? `the collector hasn't contacted this site ${c.lastIngest ? `for ${fmtAgo(sinceIngest).replace(' ago', '')}` : 'yet'} (NAS down, or its internet is)`
          : c.connection !== 'connected'
            ? `the collector can't reach the inverter (${c.connection ?? 'unknown'})`
            : (c.lastError ?? 'polls are failing');
      return { level: 'critical', label: 'Stale', detail: `Last reading ${fmtAgo(age)}: ${why}.` };
    }
    if (c.backlog > 0) return { level: 'warning', label: 'Catching up', detail: `${c.backlog} readings still queued on the NAS` };
    return { level: 'good', label: 'Live', detail: `Updated ${fmtAgo(age)}` };
  });

  let faults = $derived(
    s && ((s.inverter.faultCode ?? 0) !== 0 || (s.inverter.warningCode ?? 0) !== 0)
      ? `Fault 0x${(s.inverter.faultCode ?? 0).toString(16)} · warning 0x${(s.inverter.warningCode ?? 0).toString(16)}`
      : null,
  );

  let maxWPerKwp = $derived(s ? Math.max(1, ...s.pv.inputs.map((i) => i.wPerKwp)) : 1);
</script>

<svelte:head><title>{s ? `${fmtW(s.home.w)} home · ${s.battery.soc}%` : 'Solar'} · Live</title></svelte:head>

<header>
  <div>
    <h1>Live</h1>
    {#if s}<p class="sub">Inverter: {s.statusText}</p>{/if}
  </div>
  <div class="health {health.level}" role="status" aria-live="polite">
    <span class="dot" aria-hidden="true">
      {#if health.level === 'good'}●{:else if health.level === 'warning'}▲{:else}■{/if}
    </span>
    <span><strong>{health.label}</strong> · {health.detail}</span>
  </div>
</header>

{#if faults}
  <p class="alert critical" role="alert"><span aria-hidden="true">■</span> <strong>Inverter reports a problem</strong> · {faults}</p>
{/if}

{#if s}
  <section class="flow" class:dim={health.level === 'critical'}>
    <PowerFlow {s} />
  </section>

  <section aria-labelledby="today-h">
    <h2 id="today-h">Today</h2>
    <div class="tiles">
      <div class="tile"><span class="k"><i style="background: var(--solar)"></i>Solar generated</span><span class="v">{fmtKwh(s.today.pvKwh)}</span></div>
      <div class="tile"><span class="k"><i style="background: var(--home)"></i>Home used</span><span class="v">{fmtKwh(s.today.loadKwh)}</span></div>
      <div class="tile"><span class="k"><i style="background: var(--grid)"></i>Imported</span><span class="v">{fmtKwh(s.today.importKwh)}</span></div>
      <div class="tile"><span class="k"><i style="background: var(--grid)"></i>Exported</span><span class="v">{fmtKwh(s.today.exportKwh)}</span></div>
      <div class="tile">
        <span class="k"><i style="background: var(--battery)"></i>Battery in / out</span>
        <span class="v">{s.today.chargeKwh.toFixed(1)} / {s.today.dischargeKwh.toFixed(1)} <small>kWh</small></span>
      </div>
      <div class="tile">
        <span class="k">Self-sufficiency</span>
        <span class="v">{s.today.selfSufficiency === null ? '—' : `${Math.round(s.today.selfSufficiency * 100)}%`}</span>
      </div>
    </div>
    <p class="note">From the inverter's own daily counters. "Home used" is derived (inverter output + import − export − AC charging): this firmware has no load-energy register.</p>
  </section>

  <div class="cols">
    <div class="wide"><GridCharge control={live.control} {s} now={clock + skew} {form} /></div>

    <section aria-labelledby="pv-h" class="card">
      <h2 id="pv-h">Solar arrays</h2>
      <table>
        <thead>
          <tr><th scope="col">Input</th><th scope="col" class="num">Now</th><th scope="col" class="num">W/kWp</th><th scope="col" class="num">Today</th></tr>
        </thead>
        <tbody>
          {#each s.pv.inputs as i (i.input)}
            <tr>
              <th scope="row">
                <span class="in">{i.input} · {i.label}</span>
                <span class="bar" aria-hidden="true"><span style="width: {(i.wPerKwp / maxWPerKwp) * 100}%"></span></span>
              </th>
              <td class="num">{fmtW(i.w)}<br /><small>{i.v === null ? '—' : `${i.v.toFixed(0)} V`}</small></td>
              <td class="num">{i.wPerKwp}</td>
              <td class="num">{fmtKwh(i.todayKwh)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
      <p class="note">Bars compare output per installed kWp, so the two orientations are like-for-like. Which array is on which input is set by <code>PV1_ARRAY</code>/<code>PV2_ARRAY</code>.</p>
    </section>

    <section aria-labelledby="bat-h" class="card">
      <h2 id="bat-h">Battery</h2>
      <div class="soc" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow={s.battery.soc} aria-label="State of charge">
        <span style="width: {s.battery.soc}%"></span>
      </div>
      <dl>
        <div><dt>Charge</dt><dd>{s.battery.soc}% · {s.battery.kwhStored} of {s.battery.capacityKwh} kWh</dd></div>
        <div>
          <dt>Power</dt>
          <dd>{s.battery.w > 15 ? 'Charging' : s.battery.w < -15 ? 'Discharging' : 'Idle'} {Math.abs(s.battery.w) > 15 ? fmtW(Math.abs(s.battery.w)) : ''}</dd>
        </div>
        <div><dt>Voltage</dt><dd>{s.battery.v?.toFixed(1) ?? '—'} V</dd></div>
        <div><dt>Cell temp</dt><dd>{s.battery.cellTMin ?? '—'}–{s.battery.cellTMax ?? '—'} °C</dd></div>
        <div><dt>Health</dt><dd>{s.battery.soh}% · {s.battery.cycles ?? '—'} cycles</dd></div>
      </dl>
    </section>

    <section aria-labelledby="grid-h" class="card">
      <h2 id="grid-h">Grid &amp; inverter</h2>
      <dl>
        <div><dt>Grid</dt><dd>{s.grid.v.toFixed(1)} V · {s.grid.f.toFixed(2)} Hz</dd></div>
        <div><dt>Flow</dt><dd>{s.grid.w > 15 ? `Importing ${fmtW(s.grid.w)}` : s.grid.w < -15 ? `Exporting ${fmtW(-s.grid.w)}` : 'Idle'}</dd></div>
        <div><dt>Inverter temp</dt><dd>{s.inverter.tInner ?? '—'} °C</dd></div>
        <div><dt>Status</dt><dd>{s.statusText}</dd></div>
      </dl>
    </section>
  </div>
{:else}
  <p class="empty">{health.detail}</p>
{/if}

<style>
  header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-start;
    gap: 12px;
    margin-bottom: 8px;
  }
  h1 {
    margin: 0;
    font-size: 24px;
    font-weight: 650;
  }
  h2 {
    font-size: 15px;
    font-weight: 600;
    margin: 0 0 12px;
  }
  .sub {
    margin: 2px 0 0;
    color: var(--text-secondary);
    font-size: 14px;
  }
  .health,
  .alert {
    display: inline-flex;
    gap: 8px;
    align-items: center;
    font-size: 13px;
    padding: 6px 12px;
    border-radius: 999px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--text-secondary);
  }
  .health strong,
  .alert strong {
    color: var(--text-primary);
  }
  .good .dot {
    color: var(--good);
  }
  .warning .dot {
    color: var(--warning);
  }
  .critical .dot,
  .alert.critical span {
    color: var(--critical);
  }
  .alert {
    border-radius: var(--radius);
    margin: 0 0 12px;
  }

  .flow {
    padding: 8px 0 16px;
    transition: opacity 0.3s;
  }
  .flow.dim {
    opacity: 0.45;
  }

  section {
    margin-bottom: 24px;
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
    gap: 10px;
  }
  .tile {
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .k {
    font-size: 12.5px;
    color: var(--text-secondary);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .k i {
    width: 8px;
    height: 8px;
    border-radius: 2px;
    display: inline-block;
  }
  .v {
    font-size: 22px;
    font-weight: 620;
    font-variant-numeric: tabular-nums;
  }
  .v small {
    font-size: 13px;
    font-weight: 500;
    color: var(--text-secondary);
  }
  .note {
    font-size: 12px;
    color: var(--text-secondary);
    margin: 10px 0 0;
    line-height: 1.45;
  }
  code {
    font-size: 11.5px;
  }

  .cols {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  @media (max-width: 640px) {
    .cols {
      grid-template-columns: 1fr;
    }
  }
  .card {
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 16px;
    margin: 0;
  }
  .cols .card:first-of-type,
  .cols .wide {
    grid-column: 1 / -1;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
  }
  th,
  td {
    text-align: left;
    padding: 8px 6px;
    border-top: 1px solid var(--border);
    vertical-align: top;
    font-weight: 400;
  }
  thead th {
    border-top: 0;
    font-size: 12px;
    color: var(--text-secondary);
  }
  .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  td small {
    color: var(--text-secondary);
  }
  .in {
    display: block;
    margin-bottom: 6px;
  }
  .bar {
    display: block;
    height: 6px;
    background: var(--surface-3);
    border-radius: 3px;
    overflow: hidden;
  }
  .bar span {
    display: block;
    height: 100%;
    background: var(--solar);
    border-radius: 0 3px 3px 0;
    min-width: 2px;
  }

  .soc {
    height: 10px;
    background: var(--surface-3);
    border-radius: 5px;
    overflow: hidden;
    margin-bottom: 12px;
  }
  .soc span {
    display: block;
    height: 100%;
    background: var(--battery);
    border-radius: 0 5px 5px 0;
    min-width: 3px;
  }
  dl {
    margin: 0;
    font-size: 14px;
  }
  dl div {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 7px 0;
    border-top: 1px solid var(--border);
  }
  dl div:first-child {
    border-top: 0;
  }
  dt {
    color: var(--text-secondary);
  }
  dd {
    margin: 0;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .empty {
    color: var(--text-secondary);
    padding: 40px 0;
    text-align: center;
  }
</style>
