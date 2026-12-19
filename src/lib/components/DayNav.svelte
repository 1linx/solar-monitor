<script lang="ts">
  import { londonMidnight } from '#lib/london.ts';

  let { day, today, prev, next }: { day: string; today: string; prev: string; next: string | null } = $props();

  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long', day: 'numeric', month: 'long' });
  let title = $derived(day === today ? 'Today' : fmt.format(londonMidnight(day) + 12 * 3_600_000));
</script>

<nav class="days" aria-label="Day">
  <a href="?day={prev}" data-sveltekit-noscroll aria-label="Previous day">‹</a>
  <strong aria-current="date">{title}</strong>
  {#if next}
    <a href="?day={next}" data-sveltekit-noscroll aria-label="Next day">›</a>
    <a href="?" class="today" data-sveltekit-noscroll>Today</a>
  {:else}
    <span class="off" aria-hidden="true">›</span>
  {/if}
</nav>

<style>
  .days {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0 0 14px;
    font-size: 15px;
  }
  a,
  .off {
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
  .off {
    opacity: 0.3;
  }
  .today {
    font-size: 13.5px;
    padding: 0 12px;
    margin-left: auto;
  }
</style>
