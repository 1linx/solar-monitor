<script lang="ts">
  import type { Tick } from './LineChart.svelte';

  /**
   * One bar per x, mirrored around zero: `up` above the line, `down` below, on one shared scale.
   * Bars are capped at 24px wide, 4px rounded at the data end and square at the baseline. Each slot is
   * a hit target (pointer or arrow keys) with one tooltip.
   */
  let {
    xs,
    up,
    down,
    upName,
    downName,
    upColor,
    downColor,
    xTicks,
    fmtX,
    fmtY,
    yLabel,
    ariaLabel,
    tipExtra,
    height = 220,
  }: {
    xs: number[];
    up: number[];
    down: number[];
    upName: string;
    downName: string;
    upColor: string;
    downColor: string;
    xTicks: Tick[];
    fmtX: (x: number) => string;
    fmtY: (v: number) => string;
    yLabel: string;
    ariaLabel: string;
    tipExtra?: (i: number) => { label: string; value: string }[];
    height?: number;
  } = $props();

  let width = $state(0);
  let hover = $state<number | null>(null);
  const M = { top: 22, right: 10, bottom: 26, left: 44 };
  let iw = $derived(Math.max(0, width - M.left - M.right));
  let ih = $derived(height - M.top - M.bottom);
  let slot = $derived(xs.length ? iw / xs.length : 0);
  let bw = $derived(Math.max(2, Math.min(24, slot - 2)));

  let scale = $derived.by(() => {
    const hiV = Math.max(0, ...up);
    const loV = Math.max(0, ...down);
    const raw = Math.max(hiV, loV, 1e-9) / 3;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
    const hi = Math.max(step, Math.ceil(hiV / step) * step);
    const lo = loV > 0 ? Math.max(step, Math.ceil(loV / step) * step) : 0;
    const ticks: number[] = [];
    for (let v = -lo; v <= hi + step / 2; v += step) ticks.push(Number(v.toPrecision(6)));
    return { hi, lo, ticks };
  });
  const y = (v: number) => M.top + ((scale.hi - v) / (scale.hi + scale.lo || 1)) * ih;
  const cx = (i: number) => M.left + slot * (i + 0.5);
  const xAt = (t: number) => {
    const i = xs.indexOf(t);
    return i < 0 ? null : cx(i);
  };

  /** Bar path with a rounded data end (r ≤ 4) and a square base on the zero line. */
  function bar(i: number, v: number, sign: 1 | -1) {
    if (v <= 0) return '';
    const x0 = cx(i) - bw / 2;
    const base = y(0);
    const end = y(sign * v);
    const h = Math.abs(end - base);
    const r = Math.min(4, bw / 2, h);
    if (sign > 0)
      return `M${x0},${base}V${end + r}Q${x0},${end} ${x0 + r},${end}H${x0 + bw - r}Q${x0 + bw},${end} ${x0 + bw},${end + r}V${base}Z`;
    return `M${x0},${base}V${end - r}Q${x0},${end} ${x0 + r},${end}H${x0 + bw - r}Q${x0 + bw},${end} ${x0 + bw},${end - r}V${base}Z`;
  }

  function onMove(e: PointerEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const i = Math.floor((e.clientX - r.left - M.left) / (slot || 1));
    hover = i >= 0 && i < xs.length ? i : null;
  }
  function onKey(e: KeyboardEvent) {
    if (!xs.length) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const step = e.key === 'ArrowRight' ? 1 : -1;
      hover = Math.min(xs.length - 1, Math.max(0, (hover ?? (step > 0 ? -1 : xs.length)) + step));
    } else if (e.key === 'Escape') hover = null;
  }
  let valueText = $derived(
    hover == null ? 'Use the arrow keys to read values' : `${fmtX(xs[hover]!)}: ${upName} ${fmtY(up[hover] ?? 0)}, ${downName} ${fmtY(down[hover] ?? 0)}`,
  );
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
  onpointerleave={() => (hover = null)}
  onkeydown={onKey}
  onblur={() => (hover = null)}
>
  {#if width}
    <svg {width} {height} aria-hidden="true">
      {#each scale.ticks as t (t)}
        <line class="grid" x1={M.left} x2={M.left + iw} y1={y(t)} y2={y(t)} />
        <text class="tick" x={M.left - 6} y={y(t)} dy="0.32em" text-anchor="end">{fmtY(Math.abs(t)).replace(/\.00$/, '')}</text>
      {/each}
      <text class="tick" x={M.left - 6} y={M.top - 10} text-anchor="end">{yLabel}</text>
      {#each xTicks as t (t.v)}
        {@const px = xAt(t.v)}
        {#if px != null}<text class="tick" x={px} y={M.top + ih + 18} text-anchor="middle">{t.label}</text>{/if}
      {/each}
      {#if hover != null}<rect class="hl" x={cx(hover) - slot / 2} y={M.top} width={slot} height={ih} />{/if}
      {#each xs as _, i (i)}
        <path d={bar(i, up[i] ?? 0, 1)} fill={upColor} />
        <path d={bar(i, down[i] ?? 0, -1)} fill={downColor} />
      {/each}
      <line class="zero" x1={M.left} x2={M.left + iw} y1={y(0)} y2={y(0)} />
    </svg>
    {#if hover != null}
      {@const left = cx(hover)}
      <div class="tip" style:left="{left}px" class:flip={left > width - 170} role="status">
        <div class="tip-x">{fmtX(xs[hover]!)}</div>
        <div class="tip-row"><span class="key" style:background={upColor}></span><strong>{fmtY(up[hover] ?? 0)}</strong><span class="tip-name">{upName}</span></div>
        <div class="tip-row"><span class="key" style:background={downColor}></span><strong>{fmtY(down[hover] ?? 0)}</strong><span class="tip-name">{downName}</span></div>
        {#if tipExtra}
          {#each tipExtra(hover) as r (r.label)}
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
  .hl {
    fill: var(--text-primary);
    opacity: 0.06;
  }
  .tick {
    fill: var(--text-secondary);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .tip {
    position: absolute;
    top: 0;
    transform: translateX(16px);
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
    transform: translateX(calc(-100% - 16px));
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
  .tip-row.extra {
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
