<script lang="ts">
  import { onMount } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import LineChart, { type Series, type Tick } from '#lib/components/LineChart.svelte';
  import { londonHHMM, londonMidnight } from '#lib/london.ts';

  let { data } = $props();

  const HOUR = 3_600_000;
  const KEYS = ['A', 'B'] as const;
  const COLOR = { A: 'var(--array-a)', B: 'var(--array-b)' } as const;

  // Today's chart fills in as the 5-minute buckets land: refresh while it's on screen.
  onMount(() => {
    const t = setInterval(() => {
      if (!document.hidden && data.day === data.today) void invalidateAll();
    }, 60_000);
    return () => clearInterval(t);
  });

  const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'long' });
  const shortDayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short' });
  let dayTitle = $derived(data.day === data.today ? 'Today' : dayFmt.format(londonMidnight(data.day) + 12 * HOUR));

  const w = (v: number) => `${Math.round(v)} W/kWp`;
  const kwhKwp = (v: number) => `${v.toFixed(2)} kWh/kWp`;
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(Math.round(min % 60)).padStart(2, '0')}`;

  // ── Day chart ──
  let pts = $derived(data.series.points);
  let dayXs = $derived(pts.map((p) => p.ts + data.series.bucketMs / 2));
  let daySeries = $derived<Series[]>(
    KEYS.map((k) => ({ key: k, name: k, color: COLOR[k], values: pts.map((p) => (k === 'A' ? p.a : p.b)) })),
  );
  let hasSun = $derived(pts.some((p) => (p.a ?? 0) > 1 || (p.b ?? 0) > 1));

  /** Crop to daylight (an hour either side of any output), whole hours; a sensible default when it's dark. */
  let dayDomain = $derived.by((): [number, number] => {
    const lit = pts.filter((p) => (p.a ?? 0) > 1 || (p.b ?? 0) > 1);
    if (!lit.length) return [data.series.start + 6 * HOUR, data.series.start + 20 * HOUR];
    const lo = Math.max(data.series.start, Math.floor((lit[0]!.ts - HOUR) / HOUR) * HOUR);
    const hi = Math.min(data.series.end, Math.ceil((lit[lit.length - 1]!.ts + data.series.bucketMs + HOUR) / HOUR) * HOUR);
    return [lo, hi];
  });
  let dayTicks = $derived.by((): Tick[] => {
    const [lo, hi] = dayDomain;
    const step = hi - lo > 10 * HOUR ? 3 * HOUR : 2 * HOUR;
    const out: Tick[] = [];
    for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) out.push({ v: t, label: londonHHMM(t) });
    return out;
  });

  /** Table view: hourly averages (W/kWp averaged over an hour = Wh/kWp in that hour). */
  let hourly = $derived.by(() => {
    const m = new Map<number, { a: number[]; b: number[] }>();
    for (const p of pts) {
      const h = Math.floor(p.ts / HOUR) * HOUR;
      const e = m.get(h) ?? { a: [], b: [] };
      if (p.a != null) e.a.push(p.a);
      if (p.b != null) e.b.push(p.b);
      m.set(h, e);
    }
    const avg = (xs: number[]) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : null);
    return [...m.entries()]
      .map(([h, e]) => ({ h, a: avg(e.a), b: avg(e.b) }))
      .filter((r) => (r.a ?? 0) >= 1 || (r.b ?? 0) >= 1);
  });

  // ── Daily yield chart ──
  let yXs = $derived(data.yields.map((d) => d.ts + 12 * HOUR));
  let ySeries = $derived<Series[]>(KEYS.map((k) => ({ key: k, name: k, color: COLOR[k], values: data.yields.map((d) => (k === 'A' ? d.a : d.b)) })));
  let yDomain = $derived.by((): [number, number] => {
    if (!yXs.length) return [0, 1];
    const lo = yXs[0]! - 12 * HOUR;
    const hi = Math.max(yXs[yXs.length - 1]! + 12 * HOUR, lo + 7 * 24 * HOUR);
    return [lo, hi];
  });
  let yTicks = $derived.by((): Tick[] => {
    const n = data.yields.length;
    const every = n > 20 ? 7 : n > 10 ? 3 : 1;
    return data.yields.filter((_, i) => (n - 1 - i) % every === 0).map((d) => ({ v: d.ts + 12 * HOUR, label: shortDayFmt.format(d.ts + 12 * HOUR) }));
  });

  // ── Which input is which ──
  let c = $derived(data.check);
  let earlier = $derived(
    c.centre.pv1 != null && c.centre.pv2 != null && Math.abs(c.centre.pv1 - c.centre.pv2) >= 20
      ? c.centre.pv1 < c.centre.pv2
        ? 1
        : 2
      : null,
  );
</script>

<svelte:head><title>Arrays · Solar</title></svelte:head>

<header>
  <h1>Arrays</h1>
  <p class="sub">The two arrays compared per kWp of panels, so the 12-panel and 4-panel arrays read like-for-like.</p>
</header>

<nav class="days" aria-label="Day">
  <a href="?day={data.prev}" data-sveltekit-noscroll aria-label="Previous day">‹</a>
  <strong>{dayTitle}</strong>
  {#if data.next}
    <a href="?day={data.next}" data-sveltekit-noscroll aria-label="Next day">›</a>
    <a href="?" class="today" data-sveltekit-noscroll>Today</a>
  {:else}
    <span class="off" aria-hidden="true">›</span>
  {/if}
</nav>

<section class="tiles" aria-label="Per array">
  {#each KEYS as k (k)}
    {@const a = data.arrays[k]}
    {@const s = data.stats[k]}
    <article class="tile">
      <h2><span class="swatch" style:background={COLOR[k]}></span>Array {k} <span class="in">PV{a.input}</span></h2>
      <p class="geo">{a.panels} panels · {a.kwp.toFixed(2)} kWp · facing {a.orientation}° · {a.inclination}° tilt</p>
      <dl>
        <div><dt>Generated</dt><dd>{s.kwh == null ? '–' : `${s.kwh.toFixed(1)} kWh`}</dd></div>
        <div><dt>Per kWp</dt><dd>{s.kwhPerKwp == null ? '–' : kwhKwp(s.kwhPerKwp)}</dd></div>
        <div><dt>Peak</dt><dd>{s.peakWPerKwp == null || s.peakAt == null ? '–' : `${w(s.peakWPerKwp)} at ${londonHHMM(s.peakAt)}`}</dd></div>
        <div><dt>Share of solar</dt><dd>{s.share == null ? '–' : pct(s.share)}</dd></div>
      </dl>
      {#if s.source === 'integrated'}<p class="fine">Estimated from power; the inverter's own counter isn't in yet.</p>{/if}
    </article>
  {/each}
</section>

<section class="card" aria-labelledby="day-h">
  <div class="head">
    <h2 id="day-h">Output through the day</h2>
    <ul class="legend" aria-label="Legend">
      {#each KEYS as k (k)}<li><span class="lk" style:background={COLOR[k]}></span>Array {k}</li>{/each}
    </ul>
  </div>
  {#if pts.length && hasSun}
    <LineChart
      xs={dayXs}
      series={daySeries}
      xDomain={dayDomain}
      xTicks={dayTicks}
      fmtX={(t) => londonHHMM(t - data.series.bucketMs / 2)}
      fmtY={w}
      yLabel="W/kWp"
      gapMs={data.series.bucketMs * 3}
      ariaLabel="Output of arrays A and B in watts per kWp through {dayTitle}. Values in the table below."
    />
    <details>
      <summary>Show as a table</summary>
      <table>
        <thead><tr><th scope="col">Hour</th><th scope="col">Array A</th><th scope="col">Array B</th></tr></thead>
        <tbody>
          {#each hourly as r (r.h)}
            <tr>
              <th scope="row">{londonHHMM(r.h)}</th>
              <td>{r.a == null ? '–' : Math.round(r.a)}</td>
              <td>{r.b == null ? '–' : Math.round(r.b)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
      <p class="fine">Average W/kWp over each hour, which is also Wh per kWp generated in that hour.</p>
    </details>
  {:else}
    <p class="empty">{pts.length ? 'No solar output recorded on this day.' : 'No readings for this day.'}</p>
  {/if}
</section>

<section class="card" aria-labelledby="yield-h">
  <div class="head">
    <h2 id="yield-h">Daily yield, last 30 days</h2>
    <ul class="legend" aria-label="Legend">
      {#each KEYS as k (k)}<li><span class="lk" style:background={COLOR[k]}></span>Array {k}</li>{/each}
    </ul>
  </div>
  {#if data.yields.length >= 2}
    <LineChart
      xs={yXs}
      series={ySeries}
      xDomain={yDomain}
      xTicks={yTicks}
      fmtX={(t) => dayFmt.format(t)}
      fmtY={(v) => v.toFixed(2)}
      yLabel="kWh/kWp"
      gapMs={36 * HOUR}
      label="end"
      dots={data.yields.length <= 31}
      height={200}
      ariaLabel="Daily yield of arrays A and B in kWh per kWp over the last 30 days. Values in the table below."
    />
    <details>
      <summary>Show as a table</summary>
      <table>
        <thead><tr><th scope="col">Day</th><th scope="col">Array A</th><th scope="col">Array B</th></tr></thead>
        <tbody>
          {#each [...data.yields].reverse() as d (d.day)}
            <tr>
              <th scope="row">{shortDayFmt.format(d.ts + 12 * HOUR)}</th>
              <td>{d.a == null ? '–' : d.a.toFixed(2)}</td>
              <td>{d.b == null ? '–' : d.b.toFixed(2)}</td>
            </tr>
          {/each}
        </tbody>
      </table>
      <p class="fine">kWh per kWp, from the inverter's daily counters.</p>
    </details>
  {:else}
    <p class="empty">This builds up one day at a time{data.yields.length ? ': one day so far' : ''}.</p>
  {/if}
</section>

<section class="card check" aria-labelledby="check-h">
  <h2 id="check-h">Which input is which?</h2>
  <p class="cfg">
    Set up as: PV1 = Array {data.arrays.A.input === 1 ? 'A' : 'B'}, PV2 = Array {data.arrays.A.input === 2 ? 'A' : 'B'}
    (<code>PV1_ARRAY</code> / <code>PV2_ARRAY</code>).
  </p>

  {#if c.looksSwapped}
    <p class="verdict warn">
      <span aria-hidden="true">▲</span>
      <span>
        <strong>These look the wrong way round.</strong> Per kWp, the inverter's lifetime totals put the arrays
        {c.ratioAsConfigured?.toFixed(1)}× apart as set up, but only {c.ratioIfSwapped?.toFixed(1)}× apart if swapped. Arrays at the same tilt in
        the same place shouldn't differ that much. Set <code>PV1_ARRAY={data.arrays.A.input === 1 ? 'B' : 'A'}</code> and
        <code>PV2_ARRAY={data.arrays.A.input === 1 ? 'A' : 'B'}</code> in the server's <code>.env</code>, then restart the site.
      </span>
    </p>
  {:else if c.ratioAsConfigured != null}
    <p class="verdict ok">
      <span aria-hidden="true">✓</span>
      <span>
        Looks right. Per kWp the lifetime totals are {c.ratioAsConfigured.toFixed(1)}× apart as set up
        {#if c.ratioIfSwapped != null}(they'd be {c.ratioIfSwapped.toFixed(1)}× apart if swapped){/if}.
      </span>
    </p>
  {:else}
    <p class="verdict"><span>Waiting for the inverter's lifetime totals.</span></p>
  {/if}

  <dl class="evidence">
    {#if c.lifetime}
      <div><dt>Lifetime, PV1</dt><dd>{Math.round(c.lifetime.pv1).toLocaleString('en-GB')} kWh</dd></div>
      <div><dt>Lifetime, PV2</dt><dd>{Math.round(c.lifetime.pv2).toLocaleString('en-GB')} kWh</dd></div>
    {/if}
    {#if c.centre.pv1 != null}<div><dt>PV1 centres on</dt><dd>{hhmm(c.centre.pv1)}</dd></div>{/if}
    {#if c.centre.pv2 != null}<div><dt>PV2 centres on</dt><dd>{hhmm(c.centre.pv2)}</dd></div>{/if}
  </dl>
  {#if earlier}
    <p class="fine">
      Over the last 14 days PV{earlier}'s output is centred earlier in the day, so the array on PV{earlier} faces further east than the
      one on PV{earlier === 1 ? 2 : 1}. If you know which roof faces which way, that settles it.
    </p>
  {:else if c.centre.pv1 == null || c.centre.pv2 == null}
    <p class="fine">Timing evidence appears after a few sunny days.</p>
  {/if}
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
  .days {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0 0 14px;
    font-size: 15px;
  }
  .days a,
  .days .off {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 36px;
    min-height: 36px;
    border-radius: 999px;
    border: 1px solid var(--border);
    color: var(--text-primary);
    text-decoration: none;
    font-size: 18px;
    line-height: 1;
  }
  .days .off {
    opacity: 0.3;
  }
  .days .today {
    font-size: 13.5px;
    padding: 0 12px;
    margin-left: auto;
  }
  .tiles {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
    margin-bottom: 16px;
  }
  @media (max-width: 560px) {
    .tiles {
      grid-template-columns: 1fr;
    }
  }
  .tile,
  .card {
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 14px 16px;
  }
  .card {
    margin-bottom: 16px;
  }
  .tile h2 {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .swatch {
    width: 10px;
    height: 10px;
    border-radius: 3px;
  }
  .in {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--text-secondary);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 1px 7px;
  }
  .geo {
    margin: 4px 0 10px;
    font-size: 12.5px;
    color: var(--text-secondary);
  }
  dl {
    margin: 0;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px 12px;
  }
  dt {
    font-size: 12px;
    color: var(--text-secondary);
  }
  dd {
    margin: 2px 0 0;
    font-size: 15px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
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
  .lk {
    width: 14px;
    height: 2px;
    border-radius: 1px;
  }
  details {
    margin-top: 10px;
    font-size: 13px;
  }
  summary {
    cursor: pointer;
    color: var(--text-secondary);
  }
  table {
    border-collapse: collapse;
    margin-top: 8px;
    font-variant-numeric: tabular-nums;
  }
  th,
  td {
    text-align: right;
    padding: 3px 14px 3px 0;
    font-weight: 400;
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
    margin: 8px 0 0;
    line-height: 1.45;
  }
  .empty {
    color: var(--text-secondary);
    font-size: 14px;
    margin: 8px 0 4px;
  }
  .check h2 {
    margin-bottom: 6px;
  }
  .cfg {
    font-size: 13px;
    color: var(--text-secondary);
    margin: 0 0 10px;
  }
  code {
    font-size: 12px;
  }
  .verdict {
    display: flex;
    gap: 8px;
    font-size: 14px;
    line-height: 1.5;
    margin: 0 0 12px;
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--surface-1);
  }
  .verdict.warn > span:first-child {
    color: var(--warning);
  }
  .verdict.ok > span:first-child {
    color: var(--good);
  }
  .evidence {
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  }
</style>
