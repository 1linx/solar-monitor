<script lang="ts">
  import { enhance } from '$app/forms';
  import MirrorBars from '#lib/components/MirrorBars.svelte';
  import type { Tick } from '#lib/components/LineChart.svelte';
  import { londonHHMM } from '#lib/london.ts';
  import { fmtAgo } from '#lib/format.ts';

  let { data, form } = $props();

  const HOUR = 3_600_000;
  const gbp = (p: number) => `£${(p / 100).toFixed(2)}`;
  const kwh = (v: number) => `${v.toFixed(1)} kWh`;
  const rate = (p: number | null, unit: string) => (p == null ? '–' : `${p.toFixed(2)}p/${unit}`);

  let period = $state('month');
  let sel = $derived(data.periods.find((p) => p.key === period) ?? data.periods[0]);

  const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short' });
  const shortFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short' });
  const monthFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', month: 'short', year: 'numeric' });
  const longFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'long' });
  const range = (from: string, to: string) => {
    const f = shortFmt.format(new Date(`${from}T12:00:00Z`));
    const t = shortFmt.format(new Date(`${to}T12:00:00Z`));
    return f === t ? longFmt.format(new Date(`${to}T12:00:00Z`)) : `${f} – ${t}`;
  };

  let xs = $derived(data.daily.map((d) => d.ts + 12 * HOUR));
  let ticks = $derived.by((): Tick[] => {
    const n = xs.length;
    const every = n > 20 ? 7 : n > 10 ? 3 : 1;
    return xs.filter((_, i) => (n - 1 - i) % every === 0).map((v) => ({ v, label: shortFmt.format(v) }));
  });

  let syncing = $state(false);
  let busyCode = $state<string | null>(null);

  const span = (a: number, b: number) => `${londonHHMM(a)}–${londonHHMM(b)}`;
  const STATUS: Record<string, string> = { scheduled: 'In the schedule', charging: 'Charging now', done: 'Charged', missed: 'Missed' };
  // Happy Hour selector: suggestions start ticked; nothing is booked until you confirm.
  let chosen = $state<string[]>([]);
  let confirmBook = $state(false);
  let cancelCode = $state<string | null>(null);
  let busy = $state(false);
  $effect(() => {
    chosen = data.happy?.slots.filter((x) => x.suggested).map((x) => x.id) ?? [];
    confirmBook = false;
  });
  const toggle = (id: string) => {
    chosen = chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id];
    confirmBook = false;
  };
  let pickCost = $derived(chosen.reduce((a, id) => a + (data.happy?.slots.find((x) => x.id === id)?.tokenCost ?? 0), 0));
  let pickProblem = $derived.by(() => {
    if (!data.happy) return null;
    if (pickCost > data.happy.tokenBalance) return `That needs ${pickCost} tokens; you have ${data.happy.tokenBalance}.`;
    const days = new Map<string, number>();
    for (const t of [...data.happy.booked.map((b) => b.startAt), ...chosen.map((id) => data.happy!.slots.find((x) => x.id === id)?.startAt ?? 0)]) {
      const d = dayFmt.format(t);
      days.set(d, (days.get(d) ?? 0) + 1);
    }
    const over = [...days].find(([, n]) => n > 2);
    return over ? `Octopus allows two Happy Hours a day (${over[0]} has ${over[1]}).` : null;
  });
  const busyEnhance = () => {
    busy = true;
    return async ({ update }: { update: () => Promise<void> }) => {
      await update();
      busy = false;
      cancelCode = null;
    };
  };
  const tokenHours = (n: number) => {
    const h = Math.floor(n / 2);
    return `enough for ${h} Happy Hour${h === 1 ? '' : 's'} · use by 14 Feb`;
  };
  let octoCampaigns = $derived([...(data.octoplus?.campaigns ?? []), ...(data.happy?.joinedCampaign ? ['Saving Sessions'] : [])]);
  const evStatus = (code: string) => [...data.upcoming, ...data.past].find((e) => e.code === code)?.scheduled ?? null;
  const when = (t: number) => {
    const d = dayFmt.format(t);
    return d === dayFmt.format(data.now) ? londonHHMM(t) : `${d} ${londonHHMM(t)}`;
  };
  const pct = (a: number, b: number | null) => (b == null || b === 0 ? null : ((a - b) / b) * 100);
</script>

<svelte:head><title>Octopus · Solar</title></svelte:head>

<header>
  <h1>Octopus</h1>
  <p class="sub">Your smart meter, tariff and Octoplus events. Meter readings reach Octopus a day or so late.</p>
</header>

{#if !data.hasKey && !data.configured}
  <p class="alert" role="status">
    <span aria-hidden="true">▲</span> Not connected. Add <code>OCTOPUS_API_KEY</code> (from your Octopus account's developer settings) to the
    server's <code>.env</code> and restart the site.
  </p>
{:else}
  <div class="status">
    {#if data.sync}
      {#if data.sync.ok}
        <span class="st good"><span aria-hidden="true">●</span> Synced {fmtAgo(data.now - data.sync.at)}</span>
      {:else}
        <span class="st warn"><span aria-hidden="true">▲</span> Last sync had a problem: {data.sync.error}</span>
      {/if}
    {:else}
      <span class="st">Waiting for the first sync…</span>
    {/if}
    <form
      method="POST"
      action="?/sync"
      use:enhance={() => {
        syncing = true;
        return async ({ update }) => {
          await update();
          syncing = false;
        };
      }}
    >
      <button class="ghost small" disabled={syncing || !data.hasKey}>{syncing ? 'Syncing…' : 'Sync now'}</button>
    </form>
  </div>
  {#if form && 'error' in form && form.error}<p class="err" role="alert"><span aria-hidden="true">■</span> {form.error}</p>{/if}
  {#each data.problems as p (p.part)}
    <p class="alert" role="alert">
      <span aria-hidden="true">▲</span> <strong>Out of step with Octopus:</strong> can’t read {p.what} since {when(p.since)}{p.okAt
        ? ` (last worked ${when(p.okAt)})`
        : ''}. New bookings won’t be scheduled until this is fixed. <span class="why">{p.error}</span>
    </p>
  {/each}
  {#if data.happy?.unknownTypes.length}
    <p class="alert" role="status">
      <span aria-hidden="true">▲</span> Octopus sent event types this site doesn’t know ({data.happy.unknownTypes.join(', ')}), so they aren’t scheduled. The
      scheme may have changed.
    </p>
  {/if}

  <section class="cards" aria-label="Account">
    {#each data.tariffs.filter((t) => t.direction === 'import') as t (t.tariffCode)}
      <div class="tile">
        <span class="k"><i style="background: var(--grid)"></i>Import tariff</span>
        <span class="v">{t.name}</span>
        <span class="m">{rate(t.unitPence, 'kWh')} · standing {rate(t.standingPence, 'day')}</span>
      </div>
    {/each}
    {#each data.tariffs.filter((t) => t.direction === 'export') as t (t.tariffCode)}
      <div class="tile">
        <span class="k"><i style="background: var(--solar)"></i>Export tariff</span>
        <span class="v">{t.name}</span>
        <span class="m">{rate(t.unitPence, 'kWh')}</span>
      </div>
    {/each}
    {#if data.balance}
      <div class="tile">
        <span class="k">Account balance</span>
        <span class="v">{gbp(Math.abs(data.balance.pence))} <small>{data.balance.pence >= 0 ? 'in credit' : 'owed'}</small></span>
        <span class="m">as of {fmtAgo(data.now - data.balance.at)}</span>
      </div>
    {/if}
    {#if data.octoplus}
      <div class="tile">
        <span class="k">Octoplus</span>
        <span class="v">{data.octoplus.status === 'ENROLLED' ? 'Enrolled' : (data.octoplus.status ?? '–')}</span>
        <span class="m">{octoCampaigns.length ? octoCampaigns.join(', ') : 'No event campaigns'}</span>
      </div>
    {/if}
    {#if data.happy?.joinedCampaign}
      <div class="tile">
        <span class="k">Happy Hour tokens</span>
        <span class="v">{data.happy.tokenBalance}</span>
        <span class="m">{tokenHours(data.happy.tokenBalance)}</span>
      </div>
    {/if}
  </section>

  {#if sel}
    <section class="card" aria-labelledby="money-h">
      <div class="head">
        <h2 id="money-h">What it cost</h2>
        <div class="chips" role="group" aria-label="Period">
          {#each data.periods as p (p.key)}
            <button type="button" class:sel={p.key === period} aria-pressed={p.key === period} onclick={() => (period = p.key)}>{p.label}</button>
          {/each}
        </div>
      </div>
      <p class="range">{range(sel.from, sel.to)}{sel.money.days > 1 ? ` · ${sel.money.days} days of meter data` : ''}</p>
      <dl class="money">
        <div>
          <dt><i style="background: var(--grid)"></i>Bought from the grid</dt>
          <dd>{gbp(sel.money.importPence)} <small>{kwh(sel.money.importKwh)}</small></dd>
        </div>
        <div>
          <dt>Standing charge</dt>
          <dd>{gbp(sel.money.standingPence)}</dd>
        </div>
        <div>
          <dt><i style="background: var(--solar)"></i>Earned from export</dt>
          <dd>{gbp(sel.money.exportPence)} <small>{kwh(sel.money.exportKwh)}</small></dd>
        </div>
        <div class="net">
          <dt>Net cost</dt>
          <dd>{sel.money.netPence < 0 ? `${gbp(-sel.money.netPence)} ahead` : gbp(sel.money.netPence)}</dd>
        </div>
      </dl>
      <p class="fine">Worked out from the meter's half-hours at the rate in force at the time, VAT included. Your bill may differ slightly.</p>
    </section>
  {/if}

  {#if data.daily.length >= 2}
    <section class="card" aria-labelledby="daily-h">
      <div class="head">
        <h2 id="daily-h">Daily, last 30 days</h2>
        <ul class="legend" aria-label="Legend">
          <li><span class="sw" style:background="var(--grid)"></span>Paid (incl. standing)</li>
          <li><span class="sw" style:background="var(--solar)"></span>Earned</li>
        </ul>
      </div>
      <MirrorBars
        {xs}
        up={data.daily.map((d) => (d.importPence + d.standingPence) / 100)}
        down={data.daily.map((d) => d.exportPence / 100)}
        upName="paid"
        downName="earned"
        upColor="var(--grid)"
        downColor="var(--solar)"
        xTicks={ticks}
        fmtX={(t) => dayFmt.format(t)}
        fmtY={(v) => `£${v.toFixed(2)}`}
        yLabel=""
        tipExtra={(i) => {
          const d = data.daily[i]!;
          return [
            { label: 'imported', value: kwh(d.importKwh) },
            { label: 'exported', value: kwh(d.exportKwh) },
          ];
        }}
        ariaLabel="Daily cost of electricity bought (above the line) and money earned from export (below) over the last 30 days. Values in the table below."
      />
      <details>
        <summary>Show as a table</summary>
        <div class="scroll">
          <table>
            <thead><tr><th scope="col">Day</th><th scope="col">Imported</th><th scope="col">Paid</th><th scope="col">Exported</th><th scope="col">Earned</th><th scope="col">Net</th></tr></thead>
            <tbody>
              {#each [...data.daily].reverse() as d (d.day)}
                <tr>
                  <th scope="row">{dayFmt.format(d.ts + 12 * HOUR)}</th>
                  <td>{d.importKwh.toFixed(1)}</td>
                  <td>{gbp(d.importPence + d.standingPence)}</td>
                  <td>{d.exportKwh.toFixed(1)}</td>
                  <td>{gbp(d.exportPence)}</td>
                  <td>{gbp(d.netPence)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  {/if}

  {#if data.monthly.length}
    <section class="card" aria-labelledby="month-h">
      <h2 id="month-h">By month</h2>
      <div class="scroll">
        <table class="wide">
          <thead><tr><th scope="col">Month</th><th scope="col">Imported</th><th scope="col">Paid</th><th scope="col">Exported</th><th scope="col">Earned</th><th scope="col">Net</th></tr></thead>
          <tbody>
            {#each data.monthly as m (m.month)}
              <tr>
                <th scope="row">{monthFmt.format(m.ts + 12 * HOUR)}{m.money.days < 28 ? ` (${m.money.days} d)` : ''}</th>
                <td>{kwh(m.money.importKwh)}</td>
                <td>{gbp(m.money.importPence + m.money.standingPence)}</td>
                <td>{kwh(m.money.exportKwh)}</td>
                <td>{gbp(m.money.exportPence)}</td>
                <td>{gbp(m.money.netPence)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <p class="fine">Paid includes the standing charge. A month with fewer days of meter data is marked.</p>
    </section>
  {/if}

  {#if data.meterVsInverter}
    {@const c = data.meterVsInverter}
    <section class="card" aria-labelledby="check-h">
      <h2 id="check-h">Meter vs inverter, {longFmt.format(new Date(`${c.day}T12:00:00Z`))}</h2>
      <dl class="money three">
        <div><dt>Imported</dt><dd>{kwh(c.meterImport)} <small>meter</small></dd><dd class="sec">{c.inverterImport == null ? '–' : kwh(c.inverterImport)} <small>inverter</small></dd></div>
        <div><dt>Exported</dt><dd>{kwh(c.meterExport)} <small>meter</small></dd><dd class="sec">{c.inverterExport == null ? '–' : kwh(c.inverterExport)} <small>inverter</small></dd></div>
      </dl>
      {#if c.inverterImport != null}
        {@const d = pct(c.inverterImport, c.meterImport)}
        <p class="fine">
          {#if d != null && Math.abs(d) > 15}
            <span class="warnc" aria-hidden="true">▲</span> The inverter's import counter is {Math.abs(Math.round(d))}% {d > 0 ? 'above' : 'below'} the
            meter's. Some difference is normal (the inverter's CT clamp isn't a billing meter), but this much may mean the clamp is misplaced.
          {:else}
            The inverter's counters agree with the meter to within a normal margin. The meter is what you're billed on.
          {/if}
        </p>
      {/if}
    </section>
  {/if}

  {#if data.happy?.joinedCampaign}
    <section class="card" aria-labelledby="hh-h" id="happy">
      <h2 id="hh-h">Weekend Happy Hours</h2>
      <p class="fine first">
        Everything you import in a Happy Hour is free, and booked ones charge the battery too. Pick slots here (suggestions are ticked) or
        book in the Octopus app; either way the charge is scheduled.
      </p>
      {#if data.happy.booked.length}
        <h3>Booked</h3>
        <ul class="events">
          {#each data.happy.booked as b (b.code)}
            <li>
              <div class="ev"><strong>{dayFmt.format(b.startAt)} {span(b.startAt, b.endAt)}</strong><span class="meta">{STATUS[evStatus(b.code) ?? ''] ?? 'Booked'}</span></div>
              {#if cancelCode === b.code}
                <form method="POST" action="?/cancelHappy" class="confirm" use:enhance={busyEnhance}>
                  <input type="hidden" name="code" value={b.code} />
                  <span class="meta">Cancel this booking?</span>
                  <button class="primary small" disabled={busy}>Yes, cancel</button>
                  <button type="button" class="ghost small" onclick={() => (cancelCode = null)}>Keep</button>
                </form>
              {:else if b.startAt > data.now}
                <button class="ghost small" onclick={() => (cancelCode = b.code)}>Cancel…</button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      {#if data.happy.slots.length}
        <h3>Open slots</h3>
        <ul class="events">
          {#each data.happy.slots as x (x.id)}
            <li>
              <label class="slot" class:off={x.full}>
                <input type="checkbox" checked={chosen.includes(x.id)} disabled={x.full || busy} onchange={() => toggle(x.id)} />
                <span class="ev">
                  <strong>{dayFmt.format(x.startAt)} {span(x.startAt, x.endAt)}</strong>
                  <span class="meta">
                    {x.full ? 'Full' : `about ${x.freeKwh.toFixed(1)} kWh free${x.pence != null ? ` · ${gbp(x.pence)}` : ''}`} · {x.tokenCost} tokens
                  </span>
                  {#if !x.full}<span class="meta">house {x.loadKwh.toFixed(1)} + battery {x.chargeKwh.toFixed(1)}{x.pvKwh >= 0.05 ? ` − solar ${x.pvKwh.toFixed(1)}` : ''} kWh</span>{/if}
                </span>
              </label>
              {#if x.suggested}<span class="pick">Suggested</span>{/if}
            </li>
          {/each}
        </ul>
        <div class="bookbar">
          <span class="meta" class:bad={!!pickProblem}>
            {pickProblem ?? `${chosen.length} chosen · ${pickCost} of ${data.happy.tokenBalance} tokens`}
          </span>
          {#if confirmBook}
            <form method="POST" action="?/book" class="confirm" use:enhance={busyEnhance}>
              {#each chosen as id (id)}<input type="hidden" name="slot" value={id} />{/each}
              <span class="meta">Book {chosen.length} Happy Hour{chosen.length === 1 ? '' : 's'} for {pickCost} tokens?</span>
              <button class="primary small" disabled={busy}>{busy ? 'Booking…' : 'Book'}</button>
              <button type="button" class="ghost small" onclick={() => (confirmBook = false)}>Back</button>
            </form>
          {:else}
            <button class="primary small" disabled={!chosen.length || !!pickProblem || busy} onclick={() => (confirmBook = true)}>Book…</button>
          {/if}
        </div>
        {#if form && 'bookedCount' in form}<p class="fine" role="status">Booked {form.bookedCount}. The battery charge is in the schedule.</p>{/if}
        <p class="fine">
          Suggested: the best slots your {data.happy.tokenBalance} tokens cover, at most two a day. Estimates use your usual {data.happy.profile
            .weekendOnly
            ? 'weekend'
            : 'daily'} use by hour from {data.happy.profile.source === 'inverter'
            ? `the inverter (last ${data.happy.profile.days} days)`
            : data.happy.profile.source === 'meter'
              ? `smart-meter imports (${data.happy.profile.days} days; battery level guessed until there's inverter history)`
              : 'a rough default (no history yet)'}: what the house uses that hour, plus what the battery can take from its usual level.
        </p>
      {:else}
        <p class="empty">No open slots right now. Octopus usually announces the weekend’s Happy Hours on Thursday.</p>
      {/if}
    </section>
  {/if}

  <section class="card" aria-labelledby="ev-h">
    <h2 id="ev-h">Octoplus events</h2>
    <p class="fine first">New events are added to the schedule automatically as soon as they appear (checked every 30 minutes).</p>
    {#if data.upcoming.length}
      <ul class="events">
        {#each data.upcoming as e (e.code)}
          <li>
            <div class="ev">
              <strong>{dayFmt.format(e.startAt)} {span(e.startAt, e.endAt)}</strong>
              <span class="meta">{e.name}{e.participant ? ' · joined' : ''}</span>
              {#if !e.scheduled && e.auto?.result === 'failed'}<span class="meta">Couldn’t add it automatically: {e.auto.message}</span>{/if}
              {#if !e.scheduled && !e.gone && e.auto && e.auto.result !== 'failed'}<span class="meta">Removed from the schedule</span>{/if}
            </div>
            {#if e.gone}
              <span class="tag">Cancelled in Octopus</span>
            {:else if e.scheduled}
              <span class="tag">{STATUS[e.scheduled] ?? e.scheduled}</span>
            {:else if e.addable}
              <form
                method="POST"
                action="?/schedule"
                use:enhance={() => {
                  busyCode = e.code;
                  return async ({ update }) => {
                    await update();
                    busyCode = null;
                  };
                }}
              >
                <input type="hidden" name="code" value={e.code} />
                <button class="primary small" disabled={busyCode === e.code}>Charge for this</button>
              </form>
            {:else}
              <a class="tag" href="/schedule">Add on Schedule</a>
            {/if}
          </li>
        {/each}
      </ul>
      {#if !data.writesEnabled}<p class="fine">Control is switched off on the collector, so scheduled charges won't run until it's on.</p>{/if}
    {:else}
      <p class="empty">
        No upcoming events. Octopus announces free electricity sessions a day or two ahead; they show up here within 30 minutes.
      </p>
    {/if}
    <p class="fine">Get a notification for each new event, and when Happy Hours come out: <a href="/settings">Settings</a>.</p>
    {#if data.past.length}
      <details>
        <summary>Past events</summary>
        <ul class="events past">
          {#each data.past as e (e.code)}
            <li>
              <div class="ev">
                <strong>{dayFmt.format(e.startAt)} {new Date(e.startAt).getFullYear()} · {span(e.startAt, e.endAt)}</strong>
                <span class="meta">{e.name}{e.participant ? ' · joined' : ''}{e.scheduled ? ` · ${STATUS[e.scheduled] ?? e.scheduled}` : ''}</span>
              </div>
            </li>
          {/each}
        </ul>
      </details>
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
  .status {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 12px;
    font-size: 13px;
    color: var(--text-secondary);
  }
  .st.good span {
    color: var(--good);
  }
  .st.warn span {
    color: var(--warning);
  }
  .alert {
    font-size: 13.5px;
    padding: 10px 12px;
    border-radius: var(--radius);
    background: var(--surface-2);
    border: 1px solid var(--border);
    line-height: 1.45;
  }
  .alert span,
  .warnc {
    color: var(--warning);
  }
  .err {
    font-size: 13.5px;
    margin: 0 0 12px;
  }
  .err span {
    color: var(--critical);
  }
  code {
    font-size: 12px;
  }
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    gap: 10px;
    margin-bottom: 16px;
  }
  .tile {
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .k,
  dt {
    font-size: 12.5px;
    color: var(--text-secondary);
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .k i,
  dt i {
    width: 8px;
    height: 8px;
    border-radius: 2px;
  }
  .v {
    font-size: 16px;
    font-weight: 600;
  }
  .v small,
  dd small {
    font-size: 12px;
    color: var(--text-secondary);
    font-weight: 500;
  }
  .m {
    font-size: 12.5px;
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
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
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 8px;
  }
  .chips {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
  }
  .chips button {
    font: inherit;
    font-size: 12.5px;
    padding: 5px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--text-primary);
    cursor: pointer;
    min-height: 32px;
  }
  .chips button.sel {
    background: var(--text-primary);
    color: var(--surface-1);
    border-color: var(--text-primary);
  }
  .range {
    font-size: 13px;
    color: var(--text-secondary);
    margin: 0 0 10px;
  }
  .money {
    margin: 0;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 12px;
  }
  .money.three {
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    margin-top: 10px;
  }
  dd {
    margin: 3px 0 0;
    font-size: 18px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  dd.sec {
    font-size: 14px;
    font-weight: 500;
    color: var(--text-secondary);
  }
  .net dd {
    font-size: 20px;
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
    font-size: 13px;
  }
  table.wide {
    width: 100%;
  }
  th,
  td {
    text-align: right;
    padding: 4px 12px 4px 0;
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
  .slot {
    display: flex;
    gap: 12px;
    align-items: flex-start;
    cursor: pointer;
  }
  .slot.off {
    cursor: default;
    opacity: 0.6;
  }
  .slot input {
    width: 20px;
    height: 20px;
    margin: 2px 0 0;
    accent-color: var(--text-primary);
  }
  .bookbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }
  .confirm {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .bad::before {
    content: '▲ ';
  }
  .pick {
    font-size: 12.5px;
    font-weight: 600;
    white-space: nowrap;
    border: 1px solid var(--text-primary);
    border-radius: 999px;
    padding: 2px 9px;
  }
  h3 {
    font-size: 13px;
    font-weight: 600;
    margin: 14px 0 0;
    color: var(--text-secondary);
  }
  .why {
    display: block;
    font-size: 12.5px;
    opacity: 0.85;
    margin-top: 2px;
  }
  .fine.first {
    margin: 4px 0 0;
  }
  .empty {
    color: var(--text-secondary);
    font-size: 14px;
    margin: 8px 0 0;
    line-height: 1.45;
  }
  .events {
    list-style: none;
    margin: 10px 0 0;
    padding: 0;
  }
  .events li {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 10px 0;
    border-top: 1px solid var(--border);
  }
  .ev {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 14px;
  }
  .meta {
    font-size: 12.5px;
    color: var(--text-secondary);
  }
  .tag {
    font-size: 12.5px;
    color: var(--text-secondary);
    white-space: nowrap;
  }
  button {
    font: inherit;
    font-size: 14px;
    border-radius: 8px;
    padding: 8px 14px;
    cursor: pointer;
    border: 1px solid var(--border);
    min-height: 38px;
  }
  button.small {
    font-size: 13px;
    padding: 6px 12px;
    min-height: 34px;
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
  .ghost {
    background: transparent;
    color: var(--text-primary);
  }
</style>
