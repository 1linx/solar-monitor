<script lang="ts" module>
  export interface Series {
    key: string;
    name: string;
    /** CSS colour, e.g. var(--array-a). Marks only: text stays in text tokens. */
    color: string;
    values: (number | null)[];
  }
  export interface Tick {
    v: number;
    label: string;
  }
</script>

<script lang="ts">
  /**
   * Small SVG line chart: one y-axis, 2px lines, hairline grid, a crosshair that snaps to the nearest x with
   * one tooltip listing every series, arrow-key support, and selective direct labels (each line's peak or end).
   */
  let {
    xs,
    series,
    xDomain,
    xTicks,
    fmtX,
    fmtY,
    yLabel,
    ariaLabel,
    gapMs = Infinity,
    label = 'peak',
    dots = false,
    height = 240,
    max,
    hover = $bindable(null),
  }: {
    xs: number[];
    series: Series[];
    xDomain: [number, number];
    xTicks: Tick[];
    fmtX: (x: number) => string;
    fmtY: (y: number) => string;
    yLabel: string;
    ariaLabel: string;
    gapMs?: number;
    label?: 'peak' | 'end' | 'none';
    dots?: boolean;
    height?: number;
    /** Fixed top of the y scale (e.g. 100 for a percentage); otherwise rounded up from the data. */
    max?: number;
    /** Crosshair position (index into xs). Bind it to share one crosshair between charts. */
    hover?: number | null;
  } = $props();

  let width = $state(0);
  const uid = $props.id();
  const clipId = `plot-${uid}`;
  /** This chart has the pointer or focus, so it shows the tooltip (a bound partner shows only the crosshair). */
  let active = $state(false);

  // End labels sit to the right of the lines, so leave room for them.
  let M = $derived({ top: 22, right: label === 'end' ? 66 : 14, bottom: 26, left: 40 });
  let iw = $derived(Math.max(0, width - M.left - M.right));
  let ih = $derived(height - M.top - M.bottom);

  /** Clean y ticks: 0 to a rounded max in 3–5 steps. */
  let yTicks = $derived.by(() => {
    let hi = 0;
    for (const s of series) for (const v of s.values) if (v != null && v > hi) hi = v;
    if (hi <= 0) hi = 1;
    const raw = (max ?? hi) / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = max != null ? raw : ([1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw);
    const top = max ?? Math.ceil(hi / step) * step;
    const out: number[] = [];
    for (let v = 0; v <= top + step / 2; v += step) out.push(Number(v.toPrecision(6)));
    return out;
  });
  let yMax = $derived(yTicks[yTicks.length - 1] ?? 1);

  const x = (v: number) => M.left + ((v - xDomain[0]) / (xDomain[1] - xDomain[0] || 1)) * iw;
  const y = (v: number) => M.top + ih - (v / (yMax || 1)) * ih;

  /** Path with breaks at nulls and at time gaps longer than gapMs. */
  function path(values: (number | null)[]) {
    let d = '';
    let pen = false;
    for (let i = 0; i < xs.length; i++) {
      const v = values[i];
      if (v == null) {
        pen = false;
        continue;
      }
      if (pen && xs[i]! - xs[i - 1]! > gapMs) pen = false;
      d += `${pen ? 'L' : 'M'}${x(xs[i]!).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    }
    return d;
  }

  /** Direct labels: at each series' peak or last value; pushed apart when they would collide. */
  let labels = $derived.by(() => {
    if (label === 'none' || !iw) return [];
    const out: { key: string; name: string; text: string; cx: number; cy: number; lx: number; ly: number; anchor: string }[] = [];
    for (const s of series) {
      let idx = -1;
      for (let i = 0; i < s.values.length; i++) {
        const v = s.values[i];
        if (v == null) continue;
        if (label === 'end') idx = i;
        else if (idx < 0 || v > (s.values[idx] as number)) idx = i;
      }
      if (idx < 0 || (label === 'peak' && !(s.values[idx]! > 0))) continue;
      const cx = x(xs[idx]!);
      const cy = y(s.values[idx]!);
      if (label === 'end') {
        out.push({ key: s.key, name: s.name, text: fmtY(s.values[idx]!), cx, cy, lx: cx + 8, ly: cy + 4, anchor: 'start' });
        continue;
      }
      const anchor = cx > M.left + iw - 60 ? 'end' : cx < M.left + 60 ? 'start' : 'middle';
      out.push({ key: s.key, name: s.name, text: fmtY(s.values[idx]!), cx, cy, lx: cx, ly: cy - 8, anchor });
    }
    if (out.length === 2) {
      const [a, b] = out as [(typeof out)[number], (typeof out)[number]];
      if (label === 'end') {
        // Stacked at the right edge: keep at least one line of text between them.
        const gap = 14 - Math.abs(a.ly - b.ly);
        if (gap > 0) {
          const [hi, lo] = a.ly <= b.ly ? [a, b] : [b, a];
          hi.ly -= gap / 2;
          lo.ly += gap / 2;
        }
      } else if (Math.abs(a.lx - b.lx) < 90 && Math.abs(a.ly - b.ly) < 16) {
        // Peaks close together: drop the lower label below its point.
        const low = a.cy > b.cy ? a : b;
        low.ly = low.cy + 16;
      }
    }
    return out;
  });

  function nearest(px: number) {
    if (!xs.length || !iw) return null;
    const target = xDomain[0] + ((px - M.left) / iw) * (xDomain[1] - xDomain[0]);
    let best = 0;
    for (let i = 1; i < xs.length; i++) if (Math.abs(xs[i]! - target) < Math.abs(xs[best]! - target)) best = i;
    return best;
  }
  function onMove(e: PointerEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    active = true;
    hover = nearest(e.clientX - r.left);
  }
  function onKey(e: KeyboardEvent) {
    if (!xs.length) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      active = true;
      const step = e.key === 'ArrowRight' ? 1 : -1;
      hover = Math.min(xs.length - 1, Math.max(0, (hover ?? (step > 0 ? -1 : xs.length)) + step));
    } else if (e.key === 'Escape') hover = null;
  }

  /** What a screen reader hears as the arrow keys move the crosshair. */
  let valueText = $derived(
    hover == null
      ? 'Use the arrow keys to read values'
      : `${fmtX(xs[hover]!)}: ${series.map((s) => `${s.name} ${s.values[hover!] == null ? 'no data' : fmtY(s.values[hover!]!)}`).join(', ')}`,
  );

  let tipLeft = $derived(hover == null ? 0 : x(xs[hover]!));
</script>

<div
  class="chart"
  bind:clientWidth={width}
  style:height="{height}px"
  role="slider"
  aria-label={ariaLabel}
  aria-roledescription="chart"
  aria-valuemin={0}
  aria-valuemax={Math.max(0, xs.length - 1)}
  aria-valuenow={hover ?? 0}
  aria-valuetext={valueText}
  tabindex="0"
  onpointermove={onMove}
  onpointerleave={() => ((hover = null), (active = false))}
  onkeydown={onKey}
  onblur={() => ((hover = null), (active = false))}
>
  {#if width}
    <svg {width} {height} aria-hidden="true">
      <defs>
        <clipPath id={clipId}><rect x={M.left - 6} y={0} width={iw + 12} height={M.top + ih + 6} /></clipPath>
      </defs>
      <!-- grid + y axis -->
      {#each yTicks as t (t)}
        <line class="grid" x1={M.left} x2={M.left + iw} y1={y(t)} y2={y(t)} />
        <text class="tick" x={M.left - 6} y={y(t)} dy="0.32em" text-anchor="end">{t.toLocaleString('en-GB')}</text>
      {/each}
      <text class="unit" x={M.left - 6} y={M.top - 10} text-anchor="end">{yLabel}</text>
      {#each xTicks as t (t.v)}
        <text class="tick" x={x(t.v)} y={M.top + ih + 18} text-anchor="middle">{t.label}</text>
      {/each}

      {#if hover != null}
        <line class="cross" x1={x(xs[hover]!)} x2={x(xs[hover]!)} y1={M.top} y2={M.top + ih} />
      {/if}

      <g clip-path="url(#{clipId})">
      {#each series as s (s.key)}
        <path d={path(s.values)} fill="none" stroke={s.color} stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
        {#if dots}
          {#each s.values as v, i (i)}
            {#if v != null}<circle class="dot" cx={x(xs[i]!)} cy={y(v)} r="4" fill={s.color} />{/if}
          {/each}
        {/if}
        {#if hover != null && s.values[hover] != null}
          <circle class="dot" cx={x(xs[hover]!)} cy={y(s.values[hover]!)} r="4.5" fill={s.color} />
        {/if}
      {/each}
      </g>

      {#each labels as l (l.key)}
        <text class="dl" x={l.lx} y={l.ly} text-anchor={l.anchor}><tspan class="dl-name">{l.name}</tspan> {l.text}</text>
      {/each}
    </svg>

    {#if hover != null && active}
      <div class="tip" style:left="{tipLeft}px" class:flip={tipLeft > width - 150} role="status">
        <div class="tip-x">{fmtX(xs[hover]!)}</div>
        {#each series as s (s.key)}
          <div class="tip-row">
            <span class="key" style:background={s.color}></span>
            <strong>{s.values[hover] == null ? '–' : fmtY(s.values[hover]!)}</strong>
            <span class="tip-name">{s.name}</span>
          </div>
        {/each}
      </div>
    {/if}
  {/if}
</div>

<style>
  .chart {
    position: relative;
    width: 100%;
    user-select: none;
    -webkit-user-select: none;
    touch-action: pan-y;
  }
  svg {
    display: block;
    overflow: visible;
  }
  .chart:focus-visible {
    outline: none;
  }
  .chart:focus-visible svg {
    outline: 2px solid var(--grid);
    outline-offset: 4px;
    border-radius: 6px;
  }
  .grid {
    stroke: var(--border);
    stroke-width: 1;
    shape-rendering: crispEdges;
  }
  .cross {
    stroke: var(--text-secondary);
    stroke-width: 1;
    shape-rendering: crispEdges;
  }
  .tick,
  .unit {
    fill: var(--text-secondary);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .dot {
    stroke: var(--surface-2);
    stroke-width: 2;
  }
  .dl {
    fill: var(--text-primary);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    paint-order: stroke;
    stroke: var(--surface-2);
    stroke-width: 3px;
    stroke-linejoin: round;
  }
  .dl-name {
    fill: var(--text-secondary);
    font-weight: 500;
  }
  .tip {
    position: absolute;
    top: 0;
    transform: translateX(12px);
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 10px;
    font-size: 12.5px;
    pointer-events: none;
    white-space: nowrap;
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.25);
    z-index: 2;
  }
  .tip.flip {
    transform: translateX(calc(-100% - 12px));
  }
  .tip-x {
    color: var(--text-secondary);
    margin-bottom: 4px;
  }
  .tip-row {
    display: flex;
    align-items: center;
    gap: 8px;
    line-height: 1.6;
  }
  .tip-row strong {
    font-variant-numeric: tabular-nums;
  }
  .tip-name {
    color: var(--text-secondary);
  }
  .key {
    width: 12px;
    height: 2px;
    border-radius: 1px;
  }
</style>
