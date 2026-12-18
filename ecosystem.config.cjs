// PM2 config for the website on Scaleway. PORT, ORIGIN and the secrets live in .env (see DEPLOY.md).
module.exports = {
  apps: [
    {
      name: 'solar-monitor',
      cwd: __dirname,
      script: 'build/index.js',
      node_args: '--env-file=.env',
      // SQLite wants a single writer process: never cluster mode.
      exec_mode: 'fork',
      instances: 1,
      max_memory_restart: '300M',
      env: { NODE_ENV: 'production' },
    },
  ],
};
