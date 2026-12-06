// pm2 process definition — used by deploy.sh (pm2 startOrReload ecosystem.config.cjs)
module.exports = {
  apps: [
    {
      name: 'ema-spread-bot',
      cwd: __dirname,
      script: 'node_modules/tsx/dist/cli.mjs',
      args: 'src/index.ts',
      interpreter: 'node',
      instances: 1, // never run two copies — they would both trade
      exec_mode: 'fork',
      autorestart: true,
      min_uptime: '30s',
      max_restarts: 10,
      restart_delay: 10_000,
      kill_timeout: 30_000, // bot gets 30s to finish an in-flight order on stop/reload
      time: true,
      env: { NODE_ENV: 'production' },
    },
  ],
};
