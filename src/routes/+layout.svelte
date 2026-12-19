<script lang="ts">
  import { page } from '$app/state';
  let { children } = $props();

  /** Sign out: first delete the service worker's offline copy of the dashboard, then post the form. */
  async function signOut(e: SubmitEvent) {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    try {
      if ('caches' in window) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
    } finally {
      form.submit();
    }
  }

  const links = [
    { href: '/', label: 'Live', ready: true },
    { href: '/today', label: 'Today', ready: true },
    { href: '/schedule', label: 'Schedule', ready: true },
    { href: '/arrays', label: 'Arrays', ready: true },
    { href: '/history', label: 'History', ready: false },
    { href: '/octopus', label: 'Octopus', ready: true },
  ];
</script>

<div class="shell">
  {#if page.url.pathname !== '/login'}
  <nav aria-label="Main">
    <span class="brand">Solar</span>
    <ul>
      {#each links as l}
        <li>
          {#if l.ready}
            <a href={l.href} aria-current={page.url.pathname === l.href ? 'page' : undefined}>{l.label}</a>
          {:else}
            <span class="soon" title="Coming next">{l.label}</span>
          {/if}
        </li>
      {/each}
    </ul>
    <form method="POST" action="/logout" class="out" onsubmit={signOut}>
      <button type="submit">Sign out</button>
    </form>
  </nav>
  {/if}
  <main>
    {@render children()}
  </main>
</div>

<style>
  /* Theme tokens. Dark is the default; light follows the OS. Series colours are the reference palette's
     categorical slots 1-4 in order (dark/light steps), validated for CVD separation. */
  :global(:root) {
    color-scheme: dark;
    --surface-1: #191919;
    --surface-2: #222222;
    --surface-3: #2c2c2c;
    --border: #363636;
    --text-primary: #efefef;
    --text-secondary: #9c9c9c;
    --grid: #338ced; /* slot 1 blue */
    --solar: #e76624; /* slot 2 orange */
    --battery: #00a888; /* slot 3 aqua */
    --home: #d28e05; /* slot 4 yellow */
    /* Arrays page: the two PV arrays (slot 2 orange + slot 7 violet, validated as a pair in both modes) */
    --array-a: #e76624;
    --array-b: #9887ef;
    --good: #0aac23;
    --warning: #fbb315;
    --critical: #dc3c3d;
    --radius: 12px;
    font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
    background: var(--surface-1);
    color: var(--text-primary);
  }
  @media (prefers-color-scheme: light) {
    :global(:root) {
      color-scheme: light;
      --surface-1: #ffffff;
      --surface-2: #f5f5f5;
      --surface-3: #ebebeb;
      --border: #dddddd;
      --text-primary: #191919;
      --text-secondary: #666666;
      --grid: #257de0;
      --solar: #f47230;
      --battery: #00b894;
      --home: #f2a600;
      --array-a: #f47230;
      --array-b: #6a4ce2;
    }
  }
  :global(body) {
    margin: 0;
    -webkit-font-smoothing: antialiased;
  }
  :global(*) {
    box-sizing: border-box;
  }

  .shell {
    max-width: 960px;
    margin: 0 auto;
    /* installed PWA on iPhone draws under the status bar / home indicator */
    padding: env(safe-area-inset-top) max(16px, env(safe-area-inset-right)) calc(48px + env(safe-area-inset-bottom))
      max(16px, env(safe-area-inset-left));
  }
  .out {
    margin-left: auto;
  }
  .out button {
    font: inherit;
    font-size: 13px;
    background: none;
    border: 0;
    color: var(--text-secondary);
    cursor: pointer;
    padding: 6px 4px;
  }
  .out button:hover {
    color: var(--text-primary);
  }
  nav {
    display: flex;
    align-items: center;
    gap: 20px;
    padding: 14px 0;
    border-bottom: 1px solid var(--border);
    margin-bottom: 20px;
  }
  .brand {
    font-weight: 650;
    letter-spacing: 0.01em;
  }
  ul {
    display: flex;
    gap: 4px;
    list-style: none;
    margin: 0;
    padding: 0;
    overflow-x: auto;
  }
  a,
  .soon {
    display: block;
    padding: 6px 12px;
    border-radius: 999px;
    font-size: 14px;
    text-decoration: none;
    color: var(--text-secondary);
  }
  a[aria-current='page'] {
    background: var(--surface-3);
    color: var(--text-primary);
  }
  a:hover {
    color: var(--text-primary);
  }
  .soon {
    opacity: 0.45;
    cursor: default;
  }
</style>
