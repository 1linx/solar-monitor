<script lang="ts">
  import type { Snapshot } from '#lib/types.ts';
  import { fmtW } from '#lib/format.ts';

  let { s }: { s: Snapshot } = $props();

  const HUB = { x: 200, y: 205 };
  const R = 40; // node radius
  const HUB_R = 20;
  const IDLE_W = 15; // below this, treat a path as idle (sensor noise)

  type Node = { key: 'solar' | 'grid' | 'home' | 'battery'; name: string; x: number; y: number };
  const nodes: Record<Node['key'], Node> = {
    solar: { key: 'solar', name: 'Solar', x: 200, y: 62 },
    grid: { key: 'grid', name: 'Grid', x: 60, y: 205 },
    home: { key: 'home', name: 'Home', x: 340, y: 205 },
    battery: { key: 'battery', name: 'Battery', x: 200, y: 348 },
  };

  /** Segment between a node's edge and the hub's edge; `outward` = flow from hub to node. */
  function seg(n: Node, outward: boolean) {
    const dx = HUB.x - n.x;
    const dy = HUB.y - n.y;
    const len = Math.hypot(dx, dy);
    const ux = dx / len;
    const uy = dy / len;
    const a = { x: n.x + ux * (R + 6), y: n.y + uy * (R + 6) };
    const b = { x: HUB.x - ux * (HUB_R + 6), y: HUB.y - uy * (HUB_R + 6) };
    const [p, q] = outward ? [b, a] : [a, b];
    return `M${p.x.toFixed(1)},${p.y.toFixed(1)} L${q.x.toFixed(1)},${q.y.toFixed(1)}`;
  }

  /** Faster dots for more power: ~2 s per cycle at 100 W, ~1 s at 1 kW, floor 0.35 s. */
  const dur = (w: number) => `${Math.max(0.35, Math.min(2, 1.6 / (0.5 + Math.abs(w) / 1000))).toFixed(2)}s`;

  let flows = $derived([
    { node: nodes.solar, w: s.pv.w, outward: false, active: s.pv.w > IDLE_W },
    { node: nodes.grid, w: s.grid.w, outward: s.grid.w < 0, active: Math.abs(s.grid.w) > IDLE_W },
    { node: nodes.battery, w: s.battery.w, outward: s.battery.w > 0, active: Math.abs(s.battery.w) > IDLE_W },
    { node: nodes.home, w: s.home.w, outward: true, active: s.home.w > IDLE_W },
  ]);

  let gridVerb = $derived(s.grid.w > IDLE_W ? 'importing' : s.grid.w < -IDLE_W ? 'exporting' : 'idle');
  let batVerb = $derived(s.battery.w > IDLE_W ? 'charging' : s.battery.w < -IDLE_W ? 'discharging' : 'idle');

  let summary = $derived(
    `Solar ${fmtW(s.pv.w)}. Home using ${fmtW(s.home.w)}. Grid ${gridVerb} ${fmtW(Math.abs(s.grid.w))}. ` +
      `Battery ${s.battery.soc}% ${batVerb} ${fmtW(Math.abs(s.battery.w))}.`,
  );
  let socH = $derived(Math.max(0, Math.min(100, s.battery.soc)) / 100);
</script>

<svg viewBox="0 0 400 420" role="img" aria-label={summary}>
  <!-- paths -->
  {#each flows as f (f.node.key)}
    <path class="track" d={seg(f.node, f.outward)} />
    {#if f.active}
      <path
        class="flow"
        d={seg(f.node, f.outward)}
        style="stroke: var(--{f.node.key}); animation-duration: {dur(f.w)}"
      />
    {/if}
  {/each}

  <!-- hub -->
  <g>
    <title>Inverter: {s.statusText}</title>
    <circle class="hub" cx={HUB.x} cy={HUB.y} r={HUB_R} />
    <path class="icon" transform="translate({HUB.x - 9} {HUB.y - 9}) scale(0.75)" d="M4 4h16v16H4z M8 15c1.5-4 3-4 4 0s2.5 4 4 0" />
  </g>

  <!-- nodes -->
  {#each Object.values(nodes) as n (n.key)}
    <g>
      <title>{n.name}</title>
      <circle class="node" cx={n.x} cy={n.y} r={R} style="stroke: var(--{n.key})" />
      <g transform="translate({n.x - 14} {n.y - 14}) scale(1.1667)">
        {#if n.key === 'solar'}
          <circle class="icon" cx="12" cy="12" r="4.5" />
          <path class="icon" d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8" />
        {:else if n.key === 'grid'}
          <path class="icon" d="M7 22 12 2l5 20M8.5 16h7M9.8 10.5h4.4M5 6.5h14M5 6.5v2M19 6.5v2" />
        {:else if n.key === 'home'}
          <path class="icon" d="M3 11.5 12 4l9 7.5M5.5 9.8V20h13V9.8M10 20v-5.5h4V20" />
        {:else}
          <rect class="icon" x="3" y="6.5" width="16" height="11" rx="2" />
          <rect class="icon" x="19" y="10" width="2.5" height="4" rx="0.8" />
          <rect x="5" y="8.5" width={12 * socH} height="7" rx="1" style="fill: var(--battery)" />
        {/if}
      </g>
    </g>
  {/each}

  <!-- labels (text ink, never series colour) -->
  <g class="label">
    <text x={nodes.solar.x + R + 14} y={nodes.solar.y - 6} class="name">Solar</text>
    <text x={nodes.solar.x + R + 14} y={nodes.solar.y + 16} class="value">{fmtW(s.pv.w)}</text>

    <text x={nodes.grid.x} y={nodes.grid.y + R + 22} text-anchor="middle" class="value">{fmtW(Math.abs(s.grid.w))}</text>
    <text x={nodes.grid.x} y={nodes.grid.y + R + 40} text-anchor="middle" class="name">Grid · {gridVerb}</text>

    <text x={nodes.home.x} y={nodes.home.y + R + 22} text-anchor="middle" class="value">{fmtW(s.home.w)}</text>
    <text x={nodes.home.x} y={nodes.home.y + R + 40} text-anchor="middle" class="name">Home</text>

    <text x={nodes.battery.x + R + 14} y={nodes.battery.y - 6} class="name">Battery · {batVerb}</text>
    <text x={nodes.battery.x + R + 14} y={nodes.battery.y + 16} class="value">{s.battery.soc}% · {fmtW(Math.abs(s.battery.w))}</text>
  </g>
</svg>

<style>
  svg {
    width: 100%;
    max-width: 460px;
    display: block;
    margin: 0 auto;
    overflow: visible;
  }
  .track {
    stroke: var(--border);
    stroke-width: 2;
    fill: none;
  }
  .flow {
    fill: none;
    stroke-width: 5;
    stroke-linecap: round;
    stroke-dasharray: 0 14;
    animation: flow linear infinite;
  }
  @keyframes flow {
    to {
      stroke-dashoffset: -14;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .flow {
      animation: none;
      stroke-dasharray: 0 14;
    }
  }
  .node {
    fill: var(--surface-2);
    stroke-width: 2;
  }
  .hub {
    fill: var(--surface-3);
    stroke: var(--border);
    stroke-width: 1.5;
  }
  .icon {
    fill: none;
    stroke: var(--text-primary);
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .label text {
    fill: var(--text-primary);
  }
  .label .name {
    fill: var(--text-secondary);
    font-size: 13px;
  }
  .label .value {
    font-size: 19px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
</style>
