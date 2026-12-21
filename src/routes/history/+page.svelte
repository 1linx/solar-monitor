<script lang="ts">
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const r = $derived(data.report);
  const f = $derived(r?.flows);

  /** kWh with sensible precision: 2 dp for small numbers, fewer as they grow. */
  function kwh(v: number | null | undefined): string {
    if (v == null) return '–';
    const a = Math.abs(v);
    return a >= 1000 ? v.toFixed(0) : a >= 100 ? v.toFixed(1) : v.toFixed(2);
  }
  const pct = (part: number, whole: number) => (whole > 0.0005 ? `${Math.round((part / whole) * 100)}%` : '–');
  const soc = (v: number | null | undefined) => (v == null ? '–' : `${Math.round(v)}%`);
  const watts = (v: number | null | undefined) => (v == null ? '–' : v >= 1000 ? `${(v / 1000).toFixed(2)} kW` : `${Math.round(v)} W`);
  /** A signed difference, with no sign when it rounds to zero. */
  const diff = (v: number) => (Math.abs(v) < 0.005 ? '0.00' : `${v > 0 ? '+' : '−'}${kwh(Math.abs(v))}`);
  const money = (p: number | null | undefined) => (p == null ? '–' : `£${(p / 100).toFixed(2)}`);

  const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
  const dayOf = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(ms);

  function span(ms: number): string {
    const m = Math.round(ms / 60_000);
    if (m < 60) return `${m} min`;
    if (m < 48 * 60) return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
    return `${Math.round(m / 1440)} days`;
  }

  /** Readable period: one day with times, or a range of days, ending exclusive midnights shown as the day before. */
  const title = $derived.by(() => {
    if (!r) return '';
    const { from, to } = r;
    const isMidnight = (ms: number) => timeFmt.format(ms) === '00:00';
    if (isMidnight(from) && isMidnight(to)) {
      const last = to - 1;
      return dayOf(from) === dayOf(last) ? dayFmt.format(from) : `${dayFmt.format(from)} – ${dayFmt.format(last)}`;
    }
    if (dayOf(from) === dayOf(to - 1)) return `${dayFmt.format(from)}, ${timeFmt.format(from)}–${timeFmt.format(to)}`;
    return `${dayFmt.format(from)} ${timeFmt.format(from)} – ${dayFmt.format(to)} ${timeFmt.format(to)}`;
  });

  const RES: Record<string, string> = { raw: '10-second readings', '5min': '5-minute averages', '1h': 'hourly averages' };

  function submitOnChange(e: Event) {
    const form = (e.currentTarget as HTMLSelectElement).form;
    if ((e.currentTarget as HTMLSelectElement).value) form?.requestSubmit();
  }

  const isPreset = (key: string) => data.selected.kind === 'preset' && data.selected.preset === key;
  const eventCode = $derived(data.selected.kind === 'event' ? data.selected.code : '');
</script>

<svelte:head><title>History · Solar</title></svelte:head>

<header>
  <h1>History</h1>
  <p class="sub">Energy totals for any stretch of time: where the house’s power came from, and where the solar went.</p>
</header>

<section class="card pick" aria-label="Choose a period">
  <nav class="presets" aria-label="Quick periods">
    {#each data.presets as p (p.key)}
      <a href="?preset={p.key}" class="chip" aria-current={isPreset(p.key) ? 'true' : undefined}>{p.label}</a>
    {/each}
  </nav>

  {#if data.events.length}
    <form method="GET" class="row">
      <label for="event">Octoplus event</label>
      <select id="event" name="event" onchange={submitOnChange} value={eventCode}>
        <option value="">Choose one…</option>
        {#each data.events as e (e.code)}
          <option value={e.code}>{e.title}</option>
        {/each}
      </select>
      <button type="submit" class="btn">Show</button>
    </form>
  {/if}

  <form method="GET" class="row custom">
    <label for="from">From</label>
    <input id="from" name="from" type="datetime-local" value={data.fromLocal} required />
    <label for="to">to</label>
    <input id="to" name="to" type="datetime-local" value={data.toLocal} required />
    <button type="submit" class="btn">Show</button>
  </form>
  {#if data.error}<p class="error" role="alert">{data.error}</p>{/if}
</section>

{#if r && f}
  <section aria-labelledby="period-h">
    <div class="period">
      <h2 id="period-h">{title}</h2>
      <p class="meta">
        {span(r.to - r.from)}{#if r.until < r.to}, {span(r.until - r.from)} so far{/if}
        {#if r.resolution.length} · from {r.resolution.map((x) => RES[x]).join(', then ')}{/if}
      </p>
    </div>

    {#if r.coverage === 0}
      <p class="note">No readings for this period.</p>
    {:else}
      {#if r.coverage < 0.98}
        <p class="note">
          Readings cover {Math.round(r.coverage * 100)}% of this period. The totals only count the time with data.
        </p>
      {/if}

      <div class="tiles" aria-label="Totals">
        <div class="tile"><span class="k"><i style="background: var(--home)"></i>Home used</span><span class="v">{kwh(f.load)} <small>kWh</small></span></div>
        <div class="tile"><span class="k"><i style="background: var(--solar)"></i>Solar generated</span><span class="v">{kwh(f.pv)} <small>kWh</small></span></div>
        <div class="tile"><span class="k"><i style="background: var(--grid)"></i>Imported</span><span class="v">{kwh(f.import)} <small>kWh</small></span></div>
        <div class="tile"><span class="k"><i style="background: var(--grid)"></i>Exported</span><span class="v">{kwh(f.export)} <small>kWh</small></span></div>
        <div class="tile">
          <span class="k"><i style="background: var(--battery)"></i>Battery</span>
          <span class="v">{soc(r.soc.start)} → {soc(r.soc.end)}</span>
        </div>
        <div class="tile">
          <span class="k">Self-sufficiency</span>
          <span class="v">{r.selfSufficiency == null ? '–' : `${Math.round(r.selfSufficiency * 100)}%`}</span>
        </div>
      </div>

      {#if r.usual}
        <section class="card" aria-labelledby="usual-h">
          <h3 id="usual-h">Compared with usual</h3>
          <p class="hint">
            The same times on the previous {r.usual.days} {r.usual.kind}. A rough guide only: Octopus judges Saving
            Sessions on the meter, against its own baseline.
          </p>
          <table>
            <thead><tr><th scope="col"></th><th scope="col" class="num">This time</th><th scope="col" class="num">Usual</th><th scope="col" class="num">Difference</th></tr></thead>
            <tbody>
              <tr>
                <th scope="row">Home used</th>
                <td class="num">{kwh(f.load)}</td><td class="num">{kwh(r.usual.loadKwh)}</td>
                <td class="num">{diff(f.load - r.usual.loadKwh)}</td>
              </tr>
              <tr>
                <th scope="row">Imported</th>
                <td class="num">{kwh(f.import)}</td><td class="num">{kwh(r.usual.importKwh)}</td>
                <td class="num">{diff(f.import - r.usual.importKwh)}</td>
              </tr>
            </tbody>
          </table>
          <p class="unit">kWh</p>
        </section>
      {/if}

      <div class="grid">
        <section class="card" aria-labelledby="home-h">
          <h3 id="home-h"><i style="background: var(--home)"></i>Home use, by source</h3>
          <table>
            <thead><tr><th scope="col"></th><th scope="col" class="num">kWh</th><th scope="col" class="num">Share</th></tr></thead>
            <tbody>
              <tr><th scope="row">From solar</th><td class="num">{kwh(f.solarToHome)}</td><td class="num">{pct(f.solarToHome, f.load)}</td></tr>
              <tr><th scope="row">From battery</th><td class="num">{kwh(f.batteryToHome)}</td><td class="num">{pct(f.batteryToHome, f.load)}</td></tr>
              <tr><th scope="row">From grid</th><td class="num">{kwh(f.gridToHome)}</td><td class="num">{pct(f.gridToHome, f.load)}</td></tr>
            </tbody>
            <tfoot><tr><th scope="row">Total</th><td class="num">{kwh(f.load)}</td><td></td></tr></tfoot>
          </table>
          <dl>
            <div><dt>Average</dt><dd>{watts(r.avgLoadW)}</dd></div>
            <div><dt>Peak</dt><dd>{watts(r.peakLoadW)}</dd></div>
          </dl>
        </section>

        <section class="card" aria-labelledby="solar-h">
          <h3 id="solar-h"><i style="background: var(--solar)"></i>Solar</h3>
          <table>
            <thead><tr><th scope="col"></th><th scope="col" class="num">kWh</th><th scope="col" class="num">Share</th></tr></thead>
            <tbody>
              <tr><th scope="row">To home</th><td class="num">{kwh(f.solarToHome)}</td><td class="num">{pct(f.solarToHome, f.pv)}</td></tr>
              <tr><th scope="row">To battery</th><td class="num">{kwh(f.solarToBattery)}</td><td class="num">{pct(f.solarToBattery, f.pv)}</td></tr>
              <tr><th scope="row">To grid</th><td class="num">{kwh(f.solarToGrid)}</td><td class="num">{pct(f.solarToGrid, f.pv)}</td></tr>
            </tbody>
            <tfoot><tr><th scope="row">Generated</th><td class="num">{kwh(f.pv)}</td><td></td></tr></tfoot>
          </table>
          <dl>
            <div><dt>{data.arrays.pv1}</dt><dd>{kwh(f.pv1)} kWh</dd></div>
            <div><dt>{data.arrays.pv2}</dt><dd>{kwh(f.pv2)} kWh</dd></div>
          </dl>
        </section>

        <section class="card" aria-labelledby="grid-h">
          <h3 id="grid-h"><i style="background: var(--grid)"></i>Grid</h3>
          <table>
            <thead><tr><th scope="col"></th><th scope="col" class="num">kWh</th></tr></thead>
            <tbody>
              <tr><th scope="row">Imported for the home</th><td class="num">{kwh(f.gridToHome)}</td></tr>
              <tr><th scope="row">Imported to charge the battery</th><td class="num">{kwh(f.gridToBattery)}</td></tr>
              <tr class="sum"><th scope="row">Imported</th><td class="num">{kwh(f.import)}</td></tr>
              <tr><th scope="row">Exported from solar</th><td class="num">{kwh(f.solarToGrid)}</td></tr>
              <tr><th scope="row">Exported from battery</th><td class="num">{kwh(f.batteryToGrid)}</td></tr>
              <tr class="sum"><th scope="row">Exported</th><td class="num">{kwh(f.export)}</td></tr>
            </tbody>
          </table>
        </section>

        <section class="card" aria-labelledby="bat-h">
          <h3 id="bat-h"><i style="background: var(--battery)"></i>Battery</h3>
          <table>
            <thead><tr><th scope="col"></th><th scope="col" class="num">kWh</th></tr></thead>
            <tbody>
              <tr><th scope="row">Charged from solar</th><td class="num">{kwh(f.solarToBattery)}</td></tr>
              <tr><th scope="row">Charged from grid</th><td class="num">{kwh(f.gridToBattery)}</td></tr>
              <tr class="sum"><th scope="row">Charged</th><td class="num">{kwh(f.charge)}</td></tr>
              <tr><th scope="row">Discharged to home</th><td class="num">{kwh(f.batteryToHome)}</td></tr>
              <tr><th scope="row">Discharged to grid</th><td class="num">{kwh(f.batteryToGrid)}</td></tr>
              <tr class="sum"><th scope="row">Discharged</th><td class="num">{kwh(f.discharge)}</td></tr>
            </tbody>
          </table>
          <dl>
            <div><dt>Start / end</dt><dd>{soc(r.soc.start)} / {soc(r.soc.end)}</dd></div>
            <div><dt>Lowest / highest</dt><dd>{soc(r.soc.min)} / {soc(r.soc.max)}</dd></div>
          </dl>
        </section>
      </div>
    {/if}

    {#if r.meter}
      <section class="card" aria-labelledby="meter-h">
        <h3 id="meter-h">Smart meter (Octopus)</h3>
        {#if r.meter.received === 0 && r.meter.importKwh == null}
          <p class="hint">No meter readings for this period yet. Octopus usually sends them a day or two later.</p>
        {:else}
          <table>
            <thead><tr><th scope="col"></th><th scope="col" class="num">kWh</th><th scope="col" class="num">Cost / earned</th></tr></thead>
            <tbody>
              <tr><th scope="row">Imported</th><td class="num">{kwh(r.meter.importKwh)}</td><td class="num">{money(r.meter.importPence)}</td></tr>
              <tr><th scope="row">Exported</th><td class="num">{kwh(r.meter.exportKwh)}</td><td class="num">{money(r.meter.exportPence)}</td></tr>
            </tbody>
          </table>
          <p class="hint">
            {#if r.meter.received < r.meter.slots}
              {r.meter.received} of {r.meter.slots} half-hours received so far.
            {:else}
              What Octopus measured and billed{r.meter.slots > 48 ? '' : ', half-hour by half-hour'}. Standing charges not included.
            {/if}
          </p>
        {/if}
      </section>
    {:else if r.until === r.to}
      <p class="note">Smart meter figures need a period starting and ending on the hour or half hour.</p>
    {/if}

    {#if r.counters}
      {@const c = r.counters}
      <section class="card" aria-labelledby="counters-h">
        <h3 id="counters-h">Cross-check: the inverter’s own counters</h3>
        <p class="hint">Its daily totals for {c.days === 1 ? 'this day' : `these ${c.days} days`}, next to the figures above. They count in 0.1 kWh steps, so small differences are normal.</p>
        <table>
          <thead><tr><th scope="col"></th><th scope="col" class="num">Counters</th><th scope="col" class="num">Above</th></tr></thead>
          <tbody>
            <tr><th scope="row">Solar generated</th><td class="num">{kwh(c.pvKwh)}</td><td class="num">{kwh(f.pv)}</td></tr>
            <tr><th scope="row">Home used</th><td class="num">{kwh(c.loadKwh)}</td><td class="num">{kwh(f.load)}</td></tr>
            <tr><th scope="row">Imported</th><td class="num">{kwh(c.importKwh)}</td><td class="num">{kwh(f.import)}</td></tr>
            <tr><th scope="row">Exported</th><td class="num">{kwh(c.exportKwh)}</td><td class="num">{kwh(f.export)}</td></tr>
            <tr><th scope="row">Battery charged</th><td class="num">{kwh(c.chargeKwh)}</td><td class="num">{kwh(f.charge)}</td></tr>
            <tr><th scope="row">Battery discharged</th><td class="num">{kwh(c.dischargeKwh)}</td><td class="num">{kwh(f.discharge)}</td></tr>
          </tbody>
        </table>
        <p class="unit">kWh</p>
      </section>
    {/if}

    {#if r.coverage > 0}
      <p class="foot">
        Home use is split by source moment by moment: solar first, then battery, then grid. Inverter losses mean the
        parts can differ slightly from what went in.
      </p>
    {/if}
  </section>
{/if}

<style>
  header {
    margin-bottom: 12px;
  }
  h1 {
    margin: 0;
    font-size: 24px;
    font-weight: 650;
  }
  h2 {
    font-size: 17px;
    font-weight: 600;
    margin: 0;
  }
  h3 {
    font-size: 15px;
    font-weight: 600;
    margin: 0 0 8px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h3 i,
  .k i {
    width: 8px;
    height: 8px;
    border-radius: 2px;
    flex: none;
  }
  .sub {
    margin: 4px 0 0;
    color: var(--text-secondary);
    font-size: 14px;
    line-height: 1.45;
  }
  .card {
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 14px 16px;
    margin-bottom: 16px;
  }
  .pick {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .presets {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .chip {
    padding: 6px 12px;
    border-radius: 999px;
    background: var(--surface-3);
    color: var(--text-primary);
    text-decoration: none;
    font-size: 13.5px;
  }
  .chip[aria-current='true'] {
    background: var(--text-primary);
    color: var(--surface-1);
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: 14px;
  }
  .row label {
    color: var(--text-secondary);
  }
  select,
  input {
    font: inherit;
    color: var(--text-primary);
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 6px 8px;
    min-width: 0;
  }
  select {
    flex: 1 1 220px;
    max-width: 420px;
  }
  .btn {
    font: inherit;
    font-size: 14px;
    padding: 6px 14px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-3);
    color: var(--text-primary);
    cursor: pointer;
  }
  .error {
    margin: 0;
    color: var(--critical);
    font-size: 14px;
  }
  .period {
    margin: 4px 0 12px;
  }
  .meta,
  .hint,
  .note,
  .foot,
  .unit {
    color: var(--text-secondary);
    font-size: 13px;
    line-height: 1.45;
  }
  .meta {
    margin: 4px 0 0;
  }
  .hint {
    margin: 0 0 8px;
  }
  .note {
    margin: 0 0 12px;
  }
  .unit {
    margin: 4px 0 0;
    text-align: right;
  }
  .foot {
    margin: 0 0 16px;
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 10px;
    margin-bottom: 16px;
  }
  .tile {
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .k {
    font-size: 12.5px;
    color: var(--text-secondary);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .v {
    font-size: 18px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .v small {
    font-size: 12px;
    color: var(--text-secondary);
    font-weight: 500;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 0 16px;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
    font-variant-numeric: tabular-nums;
  }
  th,
  td {
    padding: 6px 0;
    border-bottom: 1px solid var(--border);
    text-align: left;
    font-weight: 400;
  }
  thead th {
    font-size: 12.5px;
    color: var(--text-secondary);
  }
  .num {
    text-align: right;
    padding-left: 12px;
    white-space: nowrap;
  }
  tfoot th,
  tfoot td,
  .sum th,
  .sum td {
    font-weight: 600;
  }
  tfoot th,
  tfoot td {
    border-bottom: none;
  }
  dl {
    margin: 10px 0 0;
    display: grid;
    gap: 4px;
    font-size: 13px;
  }
  dl div {
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }
  dt {
    color: var(--text-secondary);
  }
  dd {
    margin: 0;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
</style>
