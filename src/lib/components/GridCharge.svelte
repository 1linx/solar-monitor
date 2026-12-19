<script lang="ts">
  import { enhance } from '$app/forms';
  import { fmtTime, fmtW, fmtWhen } from '#lib/format.ts';
  import type { ControlView, LogEntry, Snapshot } from '#lib/types.ts';

  let {
    control,
    s,
    now,
    form,
  }: { control: ControlView; s: Snapshot | null; now: number; form: { error?: string; queued?: number } | null } = $props();

  const DURATIONS = [
    { m: 30, label: '30 min' },
    { m: 60, label: '1 h' },
    { m: 120, label: '2 h' },
    { m: 180, label: '3 h' },
    { m: 240, label: '4 h' },
  ];
  const TARGETS = [80, 90, 100];

  let step = $state<'idle' | 'choose' | 'confirmStop'>('idle');
  let minutes = $state(120);
  let targetSoc = $state(100);
  let submitting = $state(false);
  let error = $state<string | null>(null);

  $effect(() => {
    if (form?.error) error = form.error;
  });

  let active = $derived(control.active);
  let scheduled = $derived(control.owned?.find((o) => o.kind !== 'manual') ?? null);
  let settings = $derived(control.settings);
  let disabled = $derived(!control.writesEnabled || control.busy || submitting);

  /** Rough end time, as the collector will compute it on the inverter clock (never past 23:59). */
  let endsAround = $derived.by(() => {
    const [h = 0, m = 0] = fmtTime(now).split(':').map(Number);
    return h * 60 + m + minutes > 23 * 60 + 59 ? '23:59 (charges never run past midnight)' : fmtTime(now + minutes * 60_000);
  });

  const ACTIONS: Record<string, string> = {
    charge_start: 'Start grid charge',
    charge_stop: 'Stop grid charge',
    auto_stop: 'Charge ended automatically',
    schedule_add: 'Added to schedule',
    schedule_remove: 'Removed from schedule',
    schedule_start: 'Scheduled charge started',
    schedule_end: 'Scheduled charge finished',
    schedule_cancel: 'Scheduled charge stopped',
    schedule_fail: 'Scheduled charge problem',
    schedule_missed: 'Scheduled charge missed',
  };
  function label(l: LogEntry) {
    const base = ACTIONS[l.action] ?? l.action;
    if (l.action === 'charge_start' && l.params?.minutes) {
      const h = l.params.minutes >= 60 ? `${l.params.minutes / 60} h` : `${l.params.minutes} min`;
      return `${base} · ${h} to ${l.params.targetSoc}%`;
    }
    return base;
  }
  const STATUS: Record<LogEntry['status'], { icon: string; text: string; cls: string }> = {
    pending: { icon: '…', text: 'Waiting for the collector', cls: 'neutral' },
    sent: { icon: '…', text: 'Sent to the inverter', cls: 'neutral' },
    done: { icon: '✓', text: 'Done', cls: 'good' },
    failed: { icon: '■', text: 'Failed', cls: 'critical' },
    expired: { icon: '▲', text: 'Expired', cls: 'warning' },
  };

  let skewMin = $derived(settings?.clockSkewSeconds != null ? Math.round(settings.clockSkewSeconds / 60) : 0);

  const submitEnhance = () => {
    submitting = true;
    error = null;
    return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
      await update({ reset: false });
      submitting = false;
      if (!error) step = 'idle';
    };
  };
</script>

<section class="card" aria-labelledby="charge-h">
  <h2 id="charge-h">Grid charging</h2>

  <p class="state" class:on={!!active}>
    {#if active}
      <span class="dot good" aria-hidden="true">●</span>
      <span>
        <strong>Charging from the grid until {active.end}</strong> · target {active.targetSoc}%
        {#if s && s.battery.fromGridW > 30}· drawing {fmtW(s.battery.fromGridW)}{/if}
      </span>
    {:else if scheduled}
      <span class="dot good" aria-hidden="true">●</span>
      <span>
        <strong>Scheduled charge ({scheduled.kind === 'free' ? 'free electricity' : 'low-use hour'}) until {scheduled.end}</strong>
        {#if s && s.battery.fromGridW > 30}· drawing {fmtW(s.battery.fromGridW)}{/if}
        · <a href="/schedule">Schedule</a>
      </span>
    {:else if s && s.battery.fromGridW > 30}
      <span class="dot" aria-hidden="true">●</span>
      <span><strong>Charging from the grid ({fmtW(s.battery.fromGridW)})</strong> on the inverter's own schedule</span>
    {:else}
      <span class="dot muted" aria-hidden="true">○</span>
      <span>Not charging from the grid</span>
    {/if}
  </p>

  {#if control.busy}
    <p class="hint" role="status">Sending to the inverter. The collector picks this up within about 10 seconds.</p>
  {/if}

  {#if !control.writesEnabled}
    <p class="hint">
      Control is switched off on the collector. To use these buttons, set <code>ENABLE_WRITES=true</code> in the Portainer
      stack.
    </p>
  {/if}

  {#if error}
    <p class="err" role="alert"><span aria-hidden="true">■</span> {error}</p>
  {/if}

  {#if active}
    {#if step === 'confirmStop'}
      <form method="POST" action="?/chargeStop" use:enhance={submitEnhance} class="confirm">
        <p>Stop the grid charge now? Your own schedule on the inverter is left as it was.</p>
        <div class="row">
          <button type="button" class="ghost" onclick={() => (step = 'idle')}>Keep charging</button>
          <button type="submit" class="primary danger" {disabled}>Stop charging</button>
        </div>
      </form>
    {:else}
      <div class="row">
        <button type="button" class="primary" {disabled} onclick={() => (step = 'confirmStop')}>Stop charging…</button>
        <button type="button" class="ghost" {disabled} onclick={() => (step = 'choose')}>Change…</button>
      </div>
    {/if}
  {:else if step !== 'choose'}
    <button type="button" class="primary" {disabled} onclick={() => (step = 'choose')}>Charge from grid…</button>
  {/if}

  {#if step === 'choose'}
    <form method="POST" action="?/chargeStart" use:enhance={submitEnhance} class="confirm">
      <fieldset>
        <legend>For how long</legend>
        <div class="chips">
          {#each DURATIONS as d (d.m)}
            <label class:sel={minutes === d.m}><input type="radio" name="minutes" value={d.m} bind:group={minutes} />{d.label}</label>
          {/each}
        </div>
      </fieldset>
      <fieldset>
        <legend>Up to</legend>
        <div class="chips">
          {#each TARGETS as t (t)}
            <label class:sel={targetSoc === t}><input type="radio" name="targetSoc" value={t} bind:group={targetSoc} />{t}%</label>
          {/each}
        </div>
      </fieldset>
      <p>
        Charge the battery from the grid now until about <strong>{endsAround}</strong>, or until it reaches
        <strong>{targetSoc}%</strong>{#if s}&nbsp;(now {s.battery.soc}%){/if}. It stops by itself either way.
      </p>
      <div class="row">
        <button type="button" class="ghost" onclick={() => ((step = 'idle'), (error = null))}>Cancel</button>
        <button type="submit" class="primary" {disabled}>{active ? 'Replace charge' : 'Start charging'}</button>
      </div>
    </form>
  {/if}

  {#if settings}
    <details>
      <summary>Inverter charge settings</summary>
      <dl>
        <div><dt>AC charge</dt><dd>{settings.acChargeEnabled ? 'On' : 'Off'} · up to {settings.socLimit}% · power {settings.powerPercent}%</dd></div>
        {#each settings.windows as w, i (i)}
          <div>
            <dt>Window {i + 1}</dt>
            <dd>
              {w.start === w.end ? 'Not set' : `${w.start}–${w.end}`}{#if control.owned?.some((o) => o.slot === i)}&nbsp;· this app{/if}
            </dd>
          </div>
        {/each}
        <div><dt>Inverter clock</dt><dd>{settings.inverterTime?.slice(11, 16) ?? '—'}{#if Math.abs(skewMin) >= 2}&nbsp;· {Math.abs(skewMin)} min {skewMin > 0 ? 'fast' : 'slow'}{/if}</dd></div>
      </dl>
      {#if control.reportedAt}<p class="note">Read from the inverter at {fmtTime(settings.readAt)}.</p>{/if}
    </details>
  {/if}

  {#if control.log.length}
    <h3>Recent activity</h3>
    <ul class="log">
      {#each control.log as l (l.id)}
        <li>
          <span class="when">{fmtWhen(l.createdAt, now)}</span>
          <span class="what">
            {label(l)}
            <span class="st {STATUS[l.status].cls}"><span aria-hidden="true">{STATUS[l.status].icon}</span> {STATUS[l.status].text}</span>
            {#if l.message}<small>{l.message}</small>{/if}
          </span>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .card {
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 16px;
    margin: 0;
  }
  h2 {
    font-size: 15px;
    font-weight: 600;
    margin: 0 0 12px;
  }
  h3 {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-secondary);
    margin: 18px 0 6px;
  }
  .state a {
    color: inherit;
  }
  .state {
    display: flex;
    gap: 8px;
    align-items: baseline;
    margin: 0 0 12px;
    font-size: 14px;
  }
  .dot {
    color: var(--grid);
  }
  .dot.good {
    color: var(--good);
  }
  .dot.muted {
    color: var(--text-secondary);
  }
  .hint,
  .note {
    font-size: 12.5px;
    color: var(--text-secondary);
    margin: 0 0 12px;
    line-height: 1.45;
  }
  .err {
    font-size: 13px;
    margin: 0 0 12px;
    color: var(--text-primary);
  }
  .err span {
    color: var(--critical);
  }
  code {
    font-size: 11.5px;
  }
  .row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  button {
    font: inherit;
    font-size: 14px;
    border-radius: 8px;
    padding: 9px 16px;
    cursor: pointer;
    border: 1px solid var(--border);
    min-height: 40px;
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
  .primary.danger {
    background: var(--critical);
    border-color: var(--critical);
    color: #fff;
  }
  .ghost {
    background: transparent;
    color: var(--text-primary);
  }
  .confirm {
    margin-top: 4px;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface-1);
  }
  .confirm p {
    font-size: 14px;
    line-height: 1.5;
    margin: 4px 0 12px;
  }
  fieldset {
    border: 0;
    padding: 0;
    margin: 0 0 12px;
  }
  legend {
    font-size: 12.5px;
    color: var(--text-secondary);
    margin-bottom: 6px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .chips label {
    font-size: 14px;
    padding: 7px 12px;
    border-radius: 999px;
    border: 1px solid var(--border);
    cursor: pointer;
    min-height: 36px;
    display: inline-flex;
    align-items: center;
  }
  .chips label.sel {
    background: var(--text-primary);
    color: var(--surface-1);
    border-color: var(--text-primary);
  }
  .chips input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }
  .chips label:has(input:focus-visible) {
    outline: 2px solid var(--grid);
    outline-offset: 2px;
  }
  details {
    margin-top: 16px;
    font-size: 14px;
  }
  summary {
    cursor: pointer;
    color: var(--text-secondary);
    font-size: 13px;
  }
  dl {
    margin: 8px 0 0;
  }
  dl div {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 6px 0;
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
  .log {
    list-style: none;
    margin: 0;
    padding: 0;
    font-size: 13.5px;
  }
  .log li {
    display: grid;
    grid-template-columns: 7.5em 1fr;
    gap: 8px;
    padding: 8px 0;
    border-top: 1px solid var(--border);
  }
  .log li:first-child {
    border-top: 0;
  }
  .when {
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .what small {
    display: block;
    color: var(--text-secondary);
    margin-top: 2px;
    line-height: 1.4;
  }
  .st {
    font-size: 12px;
    color: var(--text-secondary);
    margin-left: 6px;
    white-space: nowrap;
  }
  .st.good span {
    color: var(--good);
  }
  .st.critical span {
    color: var(--critical);
  }
  .st.warning span {
    color: var(--warning);
  }
</style>
