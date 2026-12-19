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
    { href: '/settings', label: 'Settings', ready: true },
  ];

  // Narrow screens: a menu button instead of a row of tabs that would scroll sideways.
  let open = $state(false);
  let current = $derived(links.find((l) => l.href === page.url.pathname)?.label ?? '');
  $effect(() => {
    void page.url.pathname; // close the menu after every navigation
    open = false;
  });
  function onWindowClick(e: MouseEvent) {
    if (open && !(e.target as Element).closest('nav')) open = false;
  }
</script>

<svelte:window onclick={onWindowClick} onkeydown={(e) => e.key === 'Escape' && (open = false)} />

<div class="shell">
  {#if page.url.pathname !== '/login'}
  <nav aria-label="Main">
    <span class="brand">Solar</span>
    {#if current}<span class="here" aria-hidden="true">{current}</span>{/if}
    <button class="menu" aria-expanded={open} aria-controls="nav-links" onclick={() => (open = !open)}>
      <span class="bars" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="sr">{open ? 'Close menu' : 'Menu'}</span>
    </button>
    <div id="nav-links" class="links" class:open>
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
    </div>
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
    position: relative;
    display: flex;
    align-items: center;
    gap: 20px;
    padding: 14px 0;
    border-bottom: 1px solid var(--border);
    margin-bottom: 20px;
  }
  .links {
    display: flex;
    align-items: center;
    gap: 20px;
    flex: 1;
  }
  .here,
  .menu {
    display: none;
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }
  @media (max-width: 780px) {
    nav {
      gap: 10px;
      padding: 10px 0;
    }
    .here {
      display: block;
      font-size: 14px;
      color: var(--text-secondary);
    }
    .here::before {
      content: '/';
      margin-right: 10px;
      opacity: 0.5;
    }
    .menu {
      display: grid;
      place-items: center;
      margin-left: auto;
      width: 44px;
      height: 44px;
      background: none;
      border: 1px solid var(--border);
      border-radius: 10px;
      color: var(--text-primary);
      cursor: pointer;
    }
    .bars {
      display: grid;
      gap: 4px;
    }
    .bars i {
      display: block;
      width: 18px;
      height: 2px;
      border-radius: 1px;
      background: currentColor;
      transition: transform 0.15s ease, opacity 0.15s ease;
    }
    .menu[aria-expanded='true'] .bars i:nth-child(1) {
      transform: translateY(6px) rotate(45deg);
    }
    .menu[aria-expanded='true'] .bars i:nth-child(2) {
      opacity: 0;
    }
    .menu[aria-expanded='true'] .bars i:nth-child(3) {
      transform: translateY(-6px) rotate(-45deg);
    }
    .links {
      display: none;
      position: absolute;
      z-index: 20;
      top: calc(100% + 6px);
      right: 0;
      min-width: 220px;
      flex-direction: column;
      align-items: stretch;
      gap: 4px;
      padding: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: 0 12px 32px rgb(0 0 0 / 0.35);
    }
    .links.open {
      display: flex;
    }
    .links ul {
      flex-direction: column;
      overflow: visible;
    }
    .links a,
    .links .soon {
      padding: 11px 14px;
      border-radius: 8px;
      font-size: 15px;
    }
    .out {
      margin: 4px 0 0;
      padding-top: 4px;
      border-top: 1px solid var(--border);
    }
    .out button {
      width: 100%;
      text-align: left;
      padding: 11px 14px;
      font-size: 15px;
    }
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
