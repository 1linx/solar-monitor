<script lang="ts" module>
  export interface Band {
    key: string;
    name: string;
    /** CSS colour for the fill. Text stays in text tokens. */
    color: string;
    values: number[]; // ≥ 0
  }
</script>

<script lang="ts">
  import type { Tick } from './LineChart.svelte';

  /**
   * Mirrored stacked areas on one axis: power coming in stacks up from zero, power going out stacks down.
   * Bands are listed from the zero line outward. A crosshair snaps to the nearest x and one tooltip lists
   * every band; `hover` can be bound to share the crosshair with another chart.
   */
  let {
    xs,
    top,
    bottom,
    xDomain,
    xTicks,
    fmtX,
    fmtY,
    yLabel,
    topLabel,
    bottomLabel,
    ariaLabel,
    gapMs = Infinity,
    height = 300,
    tipExtra,
    hover = $bindable(null),
  }: {
    xs: number[];
    top: Band[];
    bottom: Band[];
    xDomain: [number, number];
    xTicks: Tick[];
    fmtX: (x: number) => string;
    fmtY: (v: number) => string;
    yLabel: string;
    topLabel: string;
    bottomLabel: string;
    ariaLabel: string;
    gapMs?: number;
    height?: number;
    /** Extra tooltip rows (e.g. battery %) for the point under the crosshair. */
    tipExtra?: (i: number) => { label: string; value: string }[];
    hover?: number | null;
  } = $props();

  let width = $state(0);
  let active = $state(false);
  const uid = $props.id();
  const clipId = `flow-${uid}`;

  const M = { top: 22, right: 14, bottom: 26, left: 40 };
  let iw = $derived(Math.max(0, width - M.left - M.right));
  let ih = $derived(height - M.top - M.bottom);

  const stackMax = (bands: Band[]) => {
    let m = 0;
    for (let i = 0; i < xs.length; i++) {
      let s = 0;
      for (const b of bands) s += b.values[i] ?? 0;
      if (s > m) m = s;
    }
    return m;
  };

  /** One step size for both halves, so the scale reads the same up and down. */
  let scale = $derived.by(() => {
    const up = stackMax(top);
    const down = stackMax(bottom);
    const raw = Math.max(up, down, 1e-9) / 3;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
    const hi = Math.max(step, Math.ceil(up / step) * step);
    const lo = Math.max(step, Math.ceil(down / step) * step);
    const ticks: number[] = [];
    for (let v = -lo; v <= hi + step / 2; v += step) ticks.push(Number(v.toPrecision(6)));
    return { hi, lo, ticks };
  });

  const x = (v: number) => M.left + ((v - xDomain[0]) / (xDomain[1] - xDomain[0] || 1)) * iw;
  const y = (v: number) => M.top + ((scale.hi - v) / (scale.hi + scale.lo)) * ih;

  /** Runs of consecutive points with no gap longer than gapMs. */
  let runs = $derived.by(() => {
    const out: [number, number][] = [];
    let s = 0;
    for (let i = 1; i <= xs.length; i++) {
      if (i === xs.length || xs[i]! - xs[i - 1]! > gapMs) {
        out.push([s, i - 1]);
        s = i;
      }
    }
    return xs.length ? out : [];
  });

  interface Shape {
    key: string;
    name: string;
    color: string;
    d: string;
    label: { x: number; y: number } | null;
  }

  function shapes(bands: Band[], sign: 1 | -1): Shape[] {
    const base = new Array<number>(xs.length).fill(0);
    return bands.map((b) => {
      const lower = base.slice();
      for (let i = 0; i < xs.length; i++) base[i] = base[i]! + (b.values[i] ?? 0);
      const upper = base.slice();
      let d = '';
      for (const [s, e] of runs) {
        if (e === s) continue;
        for (let i = s; i <= e; i++) d += `${i === s ? 'M' : 'L'}${x(xs[i]!).toFixed(1)},${y(sign * upper[i]!).toFixed(1)}`;
        for (let i = e; i >= s; i--) d += `L${x(xs[i]!).toFixed(1)},${y(sign * lower[i]!).toFixed(1)}`;
        d += 'Z';
      }
      // Name the band where it's thickest, if there's room for the text.
      let best = -1;
      let thick = 0;
      for (let i = 0; i < xs.length; i++) {
        const t = Math.abs(y(upper[i]!) - y(lower[i]!));
        if (t > thick) {
          thick = t;
          best = i;
        }
      }
      const label =
        best >= 0 && thick >= 18 ? { x: Math.min(Math.max(x(xs[best]!), M.left + 30), M.left + iw - 30), y: y((sign * (upper[best]! + lower[best]!)) / 2) } : null;
      return { key: `${sign > 0 ? 'in' : 'out'}-${b.key}`, name: b.name, color: b.color, d, label };
    });
  }

  let topShapes = $derived(iw ? shapes(top, 1) : []);
  let bottomShapes = $derived(iw ? shapes(bottom, -1) : []);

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
  const end = () => {
    hover = null;
    active = false;
  };

  let valueText = $derived.by(() => {
    if (hover == null) return 'Use the arrow keys to read values';
    const i = hover;
    const part = (bs: Band[]) => bs.map((b) => `${b.name} ${fmtY(b.values[i] ?? 0)}`).join(', ');
    const extra = tipExtra ? tipExtra(i).map((r) => `${r.label} ${r.value}`) : [];
    return [`${fmtX(xs[i]!)}`, `${topLabel}: ${part(top)}`, `${bottomLabel}: ${part(bottom)}`, ...extra].join('. ');
  });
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
  onpointerleave={end}
  onkeydown={onKey}
  onblur={end}
>
  {#if width}
    <svg {width} {height} aria-hidden="true">
      <defs>
        <clipPath id={clipId}><rect x={M.left} y={0} width={iw} height={height} /></clipPath>
      </defs>
      {#each scale.ticks as t (t)}
        <line class="grid" x1={M.left} x2={M.left + iw} y1={y(t)} y2={y(t)} />
        <text class="tick" x={M.left - 6} y={y(t)} dy="0.32em" text-anchor="end">{Math.abs(t).toLocaleString('en-GB')}</text>
      {/each}
      <text class="tick" x={M.left - 6} y={M.top - 10} text-anchor="end">{yLabel}</text>
      {#each xTicks as t (t.v)}
        <text class="tick" x={x(t.v)} y={M.top + ih + 18} text-anchor="middle">{t.label}</text>
      {/each}

      <g clip-path="url(#{clipId})">
        {#each [...topShapes, ...bottomShapes] as s (s.key)}
          <path class="band" d={s.d} fill={s.color} />
        {/each}
      </g>
      <line class="zero" x1={M.left} x2={M.left + iw} y1={y(0)} y2={y(0)} />
      <text class="side" x={M.left + 6} y={M.top + 12}>↑ {topLabel}</text>
      <text class="side" x={M.left + 6} y={M.top + ih - 6}>↓ {bottomLabel}</text>

      {#each [...topShapes, ...bottomShapes] as s (s.key)}
        {#if s.label}<text class="bl" x={s.label.x} y={s.label.y} dy="0.32em" text-anchor="middle">{s.name}</text>{/if}
      {/each}

      {#if hover != null}
        <line class="cross" x1={x(xs[hover]!)} x2={x(xs[hover]!)} y1={M.top} y2={M.top + ih} />
      {/if}
    </svg>

    {#if hover != null && active}
      {@const i = hover}
      <div class="tip" style:left="{tipLeft}px" class:flip={tipLeft > width - 170} role="status">
        <div class="tip-x">{fmtX(xs[i]!)}</div>
        <div class="tip-h">{topLabel}</div>
        {#each top as b (b.key)}
          <div class="tip-row"><span class="key" style:background={b.color}></span><strong>{fmtY(b.values[i] ?? 0)}</strong><span class="tip-name">{b.name}</span></div>
        {/each}
        <div class="tip-h">{bottomLabel}</div>
        {#each bottom as b (b.key)}
          <div class="tip-row"><span class="key" style:background={b.color}></span><strong>{fmtY(b.values[i] ?? 0)}</strong><span class="tip-name">{b.name}</span></div>
        {/each}
        {#if tipExtra}
          {#each tipExtra(i) as r (r.label)}
            <div class="tip-row extra"><strong>{r.value}</strong><span class="tip-name">{r.label}</span></div>
          {/each}
        {/if}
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
  .chart:focus-visible {
    outline: none;
  }
  .chart:focus-visible svg {
    outline: 2px solid var(--grid);
    outline-offset: 4px;
    border-radius: 6px;
  }
  svg {
    display: block;
    overflow: visible;
  }
  .grid {
    stroke: var(--border);
    stroke-width: 1;
    shape-rendering: crispEdges;
  }
  .zero {
    stroke: var(--text-secondary);
    stroke-width: 1;
    shape-rendering: crispEdges;
  }
  .band {
    /* 2px surface gap between stacked fills */
    stroke: var(--surface-2);
    stroke-width: 2;
    stroke-linejoin: round;
  }
  .cross {
    stroke: var(--text-primary);
    stroke-width: 1;
    shape-rendering: crispEdges;
    opacity: 0.7;
  }
  .tick {
    fill: var(--text-secondary);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .side {
    fill: var(--text-secondary);
    font-size: 11.5px;
    paint-order: stroke;
    stroke: var(--surface-2);
    stroke-width: 3px;
    stroke-linejoin: round;
  }
  .bl {
    fill: var(--text-primary);
    font-size: 12px;
    font-weight: 600;
    paint-order: stroke;
    stroke: var(--surface-2);
    stroke-width: 3px;
    stroke-linejoin: round;
    pointer-events: none;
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
  }
  .tip-h {
    color: var(--text-secondary);
    font-size: 11px;
    margin-top: 6px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .tip-row {
    display: flex;
    align-items: center;
    gap: 8px;
    line-height: 1.55;
  }
  .tip-row strong {
    font-variant-numeric: tabular-nums;
    min-width: 52px;
  }
  .tip-row.extra {
    margin-top: 6px;
    padding-left: 20px;
  }
  .tip-name {
    color: var(--text-secondary);
  }
  .key {
    width: 12px;
    height: 3px;
    border-radius: 1px;
  }
</style>
