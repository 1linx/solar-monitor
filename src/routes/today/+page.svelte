<script lang="ts">
  import { onMount } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import FlowChart, { type Band } from '#lib/components/FlowChart.svelte';
  import LineChart, { type Tick } from '#lib/components/LineChart.svelte';
  import DayNav from '#lib/components/DayNav.svelte';
  import { londonHHMM, londonMidnight } from '#lib/london.ts';

  let { data } = $props();

  const HOUR = 3_600_000;

  // The chart fills in as 5-minute buckets land: refresh while today is on screen.
  onMount(() => {
    const t = setInterval(() => {
      if (!document.hidden && data.day === data.today) void invalidateAll();
    }, 60_000);
    return () => clearInterval(t);
  });

  const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'long' });
  let dayTitle = $derived(data.day === data.today ? 'today' : dayFmt.format(londonMidnight(data.day) + 12 * HOUR));

  const kw = (v: number) => `${v.toFixed(2)} kW`;
  const k = (w: number) => w / 1000; // the flow chart works in kW
  const kwh = (v: number | null | undefined) => (v == null ? '–' : `${v.toFixed(1)} kWh`);
  const pct = (v: number | null | undefined) => (v == null ? '–' : `${Math.round(v)}%`);

  let pts = $derived(data.series.points);
  let xs = $derived(pts.map((p) => p.ts + data.series.bucketMs / 2));
  let hover = $state<number | null>(null);

  // Bands from the zero line outward. Solar (orange) and Home (yellow) never touch: that pair is too close
  // to tell apart side by side, so export sits against the zero line below.
  let top = $derived<Band[]>([
    { key: 'pv', name: 'Solar', color: 'var(--solar)', values: pts.map((p) => k(p.pv)) },
    { key: 'bat', name: 'Battery', color: 'var(--battery)', values: pts.map((p) => k(p.discharge)) },
    { key: 'grid', name: 'Grid', color: 'var(--grid)', values: pts.map((p) => k(p.import)) },
  ]);
  let bottom = $derived<Band[]>([
    { key: 'grid', name: 'Grid', color: 'var(--grid)', values: pts.map((p) => k(p.export)) },
    { key: 'bat', name: 'Battery', color: 'var(--battery)', values: pts.map((p) => k(p.charge)) },
    { key: 'home', name: 'Home', color: 'var(--home)', values: pts.map((p) => k(p.load)) },
  ]);
  let socSeries = $derived([{ key: 'soc', name: 'Battery', color: 'var(--battery)', values: pts.map((p) => p.soc) }]);

  const domain = $derived<[number, number]>([data.series.start, data.series.end]);
  let ticks = $derived.by((): Tick[] => {
    const out: Tick[] = [];
    for (let t = data.series.start; t <= data.series.end; t += 3 * HOUR) out.push({ v: t, label: londonHHMM(t) === '00:00' && t > data.series.start ? '24:00' : londonHHMM(t) });
    return out;
  });
  const fmtX = (t: number) => {
    const s = t - data.series.bucketMs / 2;
    return data.series.bucketMs >= HOUR ? `${londonHHMM(s)}–${londonHHMM(s + HOUR)}` : londonHHMM(s);
  };

  let e = $derived(data.summary.energy);
  let socMin = $derived(data.summary.socMin ?? minMax(pts.map((p) => p.soc))[0]);
  let socMax = $derived(data.summary.socMax ?? minMax(pts.map((p) => p.soc))[1]);
  function minMax(vs: (number | null)[]): [number | null, number | null] {
    const n = vs.filter((v): v is number => v != null);
    return n.length ? [Math.min(...n), Math.max(...n)] : [null, null];
  }

  /** Table view: kWh per hour for each flow (from the 5-minute averages), battery % at the end of the hour. */
  let hourly = $derived.by(() => {
    const k = data.series.bucketMs / HOUR / 1000;
    const m = new Map<number, { pv: number; dis: number; imp: number; load: number; chg: number; exp: number; soc: number | null }>();
    for (const p of pts) {
      const h = Math.floor(p.ts / HOUR) * HOUR;
      const r = m.get(h) ?? { pv: 0, dis: 0, imp: 0, load: 0, chg: 0, exp: 0, soc: null };
      r.pv += p.pv * k;
      r.dis += p.discharge * k;
      r.imp += p.import * k;
      r.load += p.load * k;
      r.chg += p.charge * k;
      r.exp += p.export * k;
      if (p.soc != null) r.soc = p.soc;
      m.set(h, r);
    }
    return [...m.entries()].map(([h, r]) => ({ h, ...r }));
  });
  const f2 = (v: number) => (v < 0.005 ? '–' : v.toFixed(2));
</script>

<svelte:head><title>Today · Solar</title></svelte:head>

<header>
  <h1>Today</h1>
  <p class="sub">Where the house's power came from and went, through the day.</p>
</header>

<DayNav day={data.day} today={data.today} prev={data.prev} next={data.next} />

<section class="tiles" aria-label="Totals">
  <div class="tile"><span class="k"><i style="background: var(--solar)"></i>Solar generated</span><span class="v">{kwh(e?.pvKwh)}</span></div>
  <div class="tile"><span class="k"><i style="background: var(--home)"></i>Home used</span><span class="v">{kwh(e?.loadKwh)}</span></div>
  <div class="tile"><span class="k"><i style="background: var(--grid)"></i>Imported</span><span class="v">{kwh(e?.importKwh)}</span></div>
  <div class="tile"><span class="k"><i style="background: var(--grid)"></i>Exported</span><span class="v">{kwh(e?.exportKwh)}</span></div>
  <div class="tile">
    <span class="k"><i style="background: var(--battery)"></i>Battery in / out</span>
    <span class="v">{e ? `${e.chargeKwh.toFixed(1)} / ${e.dischargeKwh.toFixed(1)}` : '–'} <small>kWh</small></span>
  </div>
  <div class="tile">
    <span class="k"><i style="background: var(--battery)"></i>Battery range</span>
    <span class="v">{socMin == null || socMax == null ? '–' : `${Math.round(socMin)}–${Math.round(socMax)}%`}</span>
  </div>
  <div class="tile">
    <span class="k">Self-sufficiency</span>
    <span class="v">{e?.selfSufficiency == null ? '–' : `${Math.round(e.selfSufficiency * 100)}%`}</span>
  </div>
</section>

<section class="card" aria-labelledby="flow-h">
  <div class="head">
    <h2 id="flow-h">Power through the day</h2>
    <ul class="legend" aria-label="Legend">
      <li><span class="sw" style:background="var(--solar)"></span>Solar</li>
      <li><span class="sw" style:background="var(--home)"></span>Home</li>
      <li><span class="sw" style:background="var(--battery)"></span>Battery</li>
      <li><span class="sw" style:background="var(--grid)"></span>Grid</li>
    </ul>
  </div>
  {#if pts.length}
    <FlowChart
      {xs}
      {top}
      {bottom}
      xDomain={domain}
      xTicks={ticks}
      {fmtX}
      fmtY={kw}
      yLabel="kW"
      topLabel="In"
      bottomLabel="Out"
      gapMs={data.series.bucketMs * 3}
      tipExtra={(i) => (pts[i]?.soc == null ? [] : [{ label: 'battery', value: pct(pts[i]!.soc) }])}
      bind:hover
      ariaLabel="Power coming in (solar, battery, grid) above the line and going out (grid export, battery charging, home) below it, through {dayTitle}. Values in the table below."
    />
    <h3 class="soc-h">Battery</h3>
    <LineChart
      {xs}
      series={socSeries}
      xDomain={domain}
      xTicks={ticks}
      {fmtX}
      fmtY={(v) => `${Math.round(v)}%`}
      yLabel="%"
      max={100}
      label="none"
      gapMs={data.series.bucketMs * 3}
      height={130}
      bind:hover
      ariaLabel="Battery charge in percent through {dayTitle}."
    />
    <details>
      <summary>Show as a table</summary>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Hour</th>
              <th scope="col">Solar</th>
              <th scope="col">Battery out</th>
              <th scope="col">Grid in</th>
              <th scope="col">Home</th>
              <th scope="col">Battery in</th>
              <th scope="col">Grid out</th>
              <th scope="col">Battery</th>
            </tr>
          </thead>
          <tbody>
            {#each hourly as r (r.h)}
              <tr>
                <th scope="row">{londonHHMM(r.h)}</th>
                <td>{f2(r.pv)}</td>
                <td>{f2(r.dis)}</td>
                <td>{f2(r.imp)}</td>
                <td>{f2(r.load)}</td>
                <td>{f2(r.chg)}</td>
                <td>{f2(r.exp)}</td>
                <td>{pct(r.soc)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <p class="fine">kWh in each hour, worked out from 5-minute averages; battery % at the end of the hour.</p>
    </details>
  {:else}
    <p class="empty">No readings for this day.</p>
  {/if}
  <p class="fine">
    Totals above come from the inverter's own counters{data.summary.source === 'live' ? ', as of the latest reading' : ''}. The chart uses 5-minute
    averages{data.series.bucketMs >= HOUR ? ' (hourly for days this old)' : ''}, so it can differ from them slightly.
  </p>
</section>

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
    font-size: 15px;
    font-weight: 600;
    margin: 0;
  }
  .sub {
    margin: 4px 0 0;
    color: var(--text-secondary);
    font-size: 14px;
    line-height: 1.45;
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
  .k i {
    width: 8px;
    height: 8px;
    border-radius: 2px;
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
  .card {
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 14px 16px;
    margin-bottom: 16px;
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 8px;
  }
  .legend {
    display: flex;
    gap: 14px;
    list-style: none;
    margin: 0;
    padding: 0;
    font-size: 12.5px;
    color: var(--text-secondary);
  }
  .legend li {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .sw {
    width: 10px;
    height: 10px;
    border-radius: 2px;
  }
  .soc-h {
    font-size: 13px;
    font-weight: 600;
    margin: 14px 0 0;
    color: var(--text-secondary);
  }
  details {
    margin-top: 10px;
    font-size: 13px;
  }
  summary {
    cursor: pointer;
    color: var(--text-secondary);
  }
  .scroll {
    overflow-x: auto;
  }
  table {
    border-collapse: collapse;
    margin-top: 8px;
    font-variant-numeric: tabular-nums;
  }
  th,
  td {
    text-align: right;
    padding: 3px 12px 3px 0;
    font-weight: 400;
    white-space: nowrap;
  }
  thead th {
    color: var(--text-secondary);
    font-size: 12px;
  }
  tbody th {
    text-align: left;
    color: var(--text-secondary);
  }
  .fine {
    font-size: 12.5px;
    color: var(--text-secondary);
    margin: 10px 0 0;
    line-height: 1.45;
  }
  .empty {
    color: var(--text-secondary);
    font-size: 14px;
    margin: 8px 0 4px;
  }
</style>
