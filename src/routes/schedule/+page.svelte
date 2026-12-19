<script lang="ts">
  import { onMount } from 'svelte';
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { londonDay, londonHHMM } from '#lib/london.ts';
  import { EVENT_LENGTHS, KIND_LABEL, LOW_USE_LEAD_MIN, planEvent, type EventKind } from '#lib/schedule.ts';
  import type { ScheduledEvent } from '#lib/types.ts';

  let { data, form } = $props();

  // svelte-ignore state_referenced_locally
  let skew = data.now - Date.now();
  let clock = $state(Date.now());
  let now = $derived(clock + skew);

  // Defaults: today, at the next whole hour.
  // svelte-ignore state_referenced_locally
  const nextHour = Math.ceil((data.now + 60_000) / 3_600_000) * 3_600_000;
  let kind = $state<EventKind>('free');
  let day = $state(londonDay(nextHour));
  let time = $state(londonHHMM(nextHour));
  let minutes = $state(60);
  let submitting = $state(false);
  let error = $state<string | null>(null);
  let confirmCancel = $state<number | null>(null);

  $effect(() => {
    if (form && 'error' in form && form.error) error = form.error;
  });

  onMount(() => {
    const t = setInterval(() => (clock = Date.now()), 30_000);
    // Statuses change as the collector reports in: refresh while the page is open.
    const r = setInterval(() => {
      if (!document.hidden) void invalidateAll();
    }, 15_000);
    return () => {
      clearInterval(t);
      clearInterval(r);
    };
  });

  let plan = $derived(planEvent(kind, day, time, minutes, now));

  const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short' });
  function whenText(ms: number) {
    const d = londonDay(ms);
    if (d === londonDay(now)) return 'Today';
    if (d === londonDay(now + 86_400_000)) return 'Tomorrow';
    return dayFmt.format(ms);
  }
  const span = (a: number, b: number) => `${londonHHMM(a)}–${londonHHMM(b)}`;

  const STATUS: Record<ScheduledEvent['status'], { icon: string; text: string; cls: string }> = {
    scheduled: { icon: '○', text: 'Scheduled', cls: 'neutral' },
    charging: { icon: '●', text: 'Charging', cls: 'good' },
    done: { icon: '✓', text: 'Done', cls: 'good' },
    missed: { icon: '▲', text: 'Missed', cls: 'warning' },
    cancelled: { icon: '–', text: 'Removed', cls: 'neutral' },
  };

  const lengthLabel = (m: number) => (m < 60 ? `${m} min` : `${m / 60} h`);

  const addEnhance = () => {
    submitting = true;
    error = null;
    return async ({ result, update }: { result: { type: string }; update: (o?: { reset?: boolean }) => Promise<void> }) => {
      await update({ reset: false });
      submitting = false;
    };
  };
  const cancelEnhance = () => {
    error = null;
    return async ({ update }: { update: () => Promise<void> }) => {
      await update();
      confirmCancel = null;
    };
  };
</script>

<svelte:head><title>Schedule · Solar</title></svelte:head>

<header>
  <h1>Schedule</h1>
  <p class="sub">Fill the battery around Octopus events. The collector runs these by itself, even if the internet drops.</p>
</header>

{#if !data.writesEnabled}
  <p class="alert" role="status">
    <span aria-hidden="true">▲</span> Control is switched off on the collector, so nothing here will run. Set
    <code>ENABLE_WRITES=true</code> in the Portainer stack.
  </p>
{/if}

<section class="card" aria-labelledby="add-h">
  <h2 id="add-h">Add an event</h2>
  <form method="POST" action="?/add" use:enhance={addEnhance}>
    <fieldset>
      <legend>What is it?</legend>
      <div class="kinds">
        <label class="kind" class:sel={kind === 'free'}>
          <input type="radio" name="kind" value="free" bind:group={kind} />
          <strong>Free electricity</strong>
          <span>Charges during the event and runs the house on free power.</span>
        </label>
        <label class="kind" class:sel={kind === 'low'}>
          <input type="radio" name="kind" value="low" bind:group={kind} />
          <strong>Low-use hour</strong>
          <span>Charges beforehand, so the battery is full when it starts.</span>
        </label>
      </div>
    </fieldset>

    <fieldset>
      <legend>When is it?</legend>
      <div class="when">
        <label>Date <input type="date" name="day" bind:value={day} required /></label>
        <label>Starts <input type="time" name="time" bind:value={time} step="60" required /></label>
      </div>
      <div class="chips" role="group" aria-label="How long">
        {#each EVENT_LENGTHS as m (m)}
          <label class:sel={minutes === m}><input type="radio" name="minutes" value={m} bind:group={minutes} />{lengthLabel(m)}</label>
        {/each}
      </div>
    </fieldset>

    <div class="preview" aria-live="polite">
      {#if plan.ok}
        <p>
          <strong>Charges {whenText(plan.chargeStart).toLowerCase() === 'today' ? 'today' : whenText(plan.chargeStart)}, {span(plan.chargeStart, plan.chargeEnd)}</strong>
          {#if kind === 'free'}
            · during the event, {span(plan.eventStart, plan.eventEnd)}
          {:else}
            · full for {londonHHMM(plan.eventStart)} (starts up to {LOW_USE_LEAD_MIN / 60} h before)
          {/if}
        </p>
        {#if plan.note}<p class="note">Note: {plan.note}.</p>{/if}
      {:else}
        <p class="note">{plan.error}</p>
      {/if}
    </div>

    {#if error}<p class="err" role="alert"><span aria-hidden="true">■</span> {error}</p>{/if}

    <button type="submit" class="primary" disabled={!plan.ok || submitting}>Add to schedule</button>
  </form>
</section>

<section aria-labelledby="up-h">
  <h2 id="up-h">Coming up</h2>
  {#if data.upcoming.length}
    <ul class="events">
      {#each data.upcoming as e (e.id)}
        <li>
          <div class="ev">
            <span class="tag {e.kind}">{KIND_LABEL[e.kind]}</span>
            <strong>{whenText(e.eventStart)} {span(e.eventStart, e.eventEnd)}</strong>
            <span class="meta">
              Charge {whenText(e.chargeStart) !== whenText(e.eventStart) ? `${whenText(e.chargeStart)} ` : ''}{span(e.chargeStart, e.chargeEnd)}
              · <span class="st {STATUS[e.status].cls}"><span aria-hidden="true">{STATUS[e.status].icon}</span> {STATUS[e.status].text}</span>
            </span>
            {#if e.message}<small>{e.message}</small>{/if}
          </div>
          {#if confirmCancel === e.id}
            <form method="POST" action="?/cancel" use:enhance={cancelEnhance} class="row">
              <input type="hidden" name="id" value={e.id} />
              <button type="button" class="ghost" onclick={() => (confirmCancel = null)}>Keep</button>
              <button type="submit" class="primary danger">Remove</button>
            </form>
          {:else}
            <button type="button" class="ghost" onclick={() => (confirmCancel = e.id)}>Remove…</button>
          {/if}
        </li>
      {/each}
    </ul>
  {:else}
    <p class="empty">Nothing scheduled.</p>
  {/if}
</section>

{#if data.past.length}
  <section aria-labelledby="past-h">
    <h2 id="past-h">Recent</h2>
    <ul class="events past">
      {#each data.past as e (e.id)}
        <li>
          <div class="ev">
            <span class="tag {e.kind}">{KIND_LABEL[e.kind]}</span>
            <strong>{whenText(e.eventStart)} {span(e.eventStart, e.eventEnd)}</strong>
            <span class="meta"><span class="st {STATUS[e.status].cls}"><span aria-hidden="true">{STATUS[e.status].icon}</span> {STATUS[e.status].text}</span></span>
            {#if e.message}<small>{e.message}</small>{/if}
          </div>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  header {
    margin-bottom: 16px;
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
    margin: 4px 0 0;
    color: var(--text-secondary);
    font-size: 14px;
    line-height: 1.45;
  }
  section {
    margin-bottom: 24px;
  }
  .card {
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 16px;
  }
  .alert {
    font-size: 13.5px;
    padding: 10px 12px;
    border-radius: var(--radius);
    background: var(--surface-2);
    border: 1px solid var(--border);
    margin: 0 0 16px;
    line-height: 1.45;
  }
  .alert span {
    color: var(--warning);
  }
  code {
    font-size: 12px;
  }
  fieldset {
    border: 0;
    padding: 0;
    margin: 0 0 16px;
  }
  legend {
    font-size: 13px;
    color: var(--text-secondary);
    margin-bottom: 8px;
  }
  .kinds {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  @media (max-width: 520px) {
    .kinds {
      grid-template-columns: 1fr;
    }
  }
  .kind {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: 10px;
    cursor: pointer;
    background: var(--surface-1);
  }
  .kind strong {
    font-size: 15px;
  }
  .kind span {
    font-size: 13px;
    color: var(--text-secondary);
    line-height: 1.4;
  }
  .kind.sel {
    border-color: var(--text-primary);
    box-shadow: inset 0 0 0 1px var(--text-primary);
  }
  .kind input,
  .chips input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }
  .kind:has(input:focus-visible),
  .chips label:has(input:focus-visible) {
    outline: 2px solid var(--grid);
    outline-offset: 2px;
  }
  .when {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .when label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12.5px;
    color: var(--text-secondary);
  }
  .when input {
    font: inherit;
    font-size: 16px; /* no zoom-on-focus on iPhone */
    color: var(--text-primary);
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 10px;
    min-height: 42px;
    color-scheme: light dark;
  }
  .chips {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .chips label {
    font-size: 14px;
    padding: 7px 14px;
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
  .preview {
    background: var(--surface-1);
    border-radius: 10px;
    padding: 10px 12px;
    margin-bottom: 12px;
    font-size: 14px;
    line-height: 1.5;
  }
  .preview p {
    margin: 0;
  }
  .note {
    color: var(--text-secondary);
    font-size: 13px;
    margin-top: 2px !important;
  }
  .err {
    font-size: 13.5px;
    margin: 0 0 12px;
  }
  .err span {
    color: var(--critical);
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
  .row {
    display: flex;
    gap: 8px;
  }
  .events {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .events li {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    background: var(--surface-2);
    border-radius: var(--radius);
    margin-bottom: 8px;
  }
  .ev {
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: 14px;
    min-width: 0;
  }
  .ev small {
    color: var(--text-secondary);
    font-size: 12.5px;
    line-height: 1.4;
  }
  .meta {
    font-size: 13px;
    color: var(--text-secondary);
  }
  .tag {
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--text-secondary);
  }
  .tag.free::before,
  .tag.low::before {
    content: '';
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 2px;
    margin-right: 6px;
  }
  .tag.free::before {
    background: var(--grid);
  }
  .tag.low::before {
    background: var(--battery);
  }
  .st.good span {
    color: var(--good);
  }
  .st.warning span {
    color: var(--warning);
  }
  .past li {
    opacity: 0.85;
  }
  .empty {
    color: var(--text-secondary);
    font-size: 14px;
  }
</style>
