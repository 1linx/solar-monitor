<script lang="ts">
  let { data, form } = $props();
</script>

<svelte:head><title>Sign in · Solar</title></svelte:head>

<div class="wrap">
  <form method="POST" class="card">
    <img src="/icons/icon-192.png" alt="" width="56" height="56" />
    <h1>Solar</h1>
    {#if !data.configured}
      <p class="err" role="alert">Login isn't configured on the server yet (see DEPLOY.md).</p>
    {/if}
    <label for="password">Password</label>
    <!-- svelte-ignore a11y_autofocus -->
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus />
    <label for="code">Authenticator code</label>
    <input
      id="code"
      name="code"
      type="text"
      inputmode="numeric"
      autocomplete="one-time-code"
      pattern={'[0-9 ]{6,7}'}
      maxlength="7"
      placeholder="123 456"
      required
    />
    {#if form?.error}<p class="err" role="alert">{form.error}</p>{/if}
    <button type="submit">Sign in</button>
  </form>
</div>

<style>
  .wrap {
    min-height: 70vh;
    display: grid;
    place-items: center;
  }
  .card {
    width: min(340px, 100%);
    background: var(--surface-2);
    border-radius: var(--radius);
    padding: 28px 24px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  img {
    border-radius: 14px;
    align-self: center;
  }
  h1 {
    text-align: center;
    font-size: 20px;
    margin: 4px 0 10px;
  }
  label {
    font-size: 13px;
    color: var(--text-secondary);
  }
  input {
    font: inherit;
    font-size: 16px; /* stops iOS zooming on focus */
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--surface-1);
    color: var(--text-primary);
  }
  input:focus {
    outline: 2px solid var(--grid);
    outline-offset: 1px;
  }
  button {
    font: inherit;
    font-weight: 600;
    margin-top: 6px;
    padding: 10px;
    border-radius: 8px;
    border: 0;
    background: var(--text-primary);
    color: var(--surface-1);
    cursor: pointer;
  }
  .err {
    margin: 0;
    font-size: 13px;
    color: var(--text-primary);
  }
  .err::before {
    content: '■ ';
    color: var(--critical);
  }
</style>
