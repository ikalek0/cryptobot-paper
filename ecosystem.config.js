// PM2 ecosystem — 2-process ablation: baseline ML + rules-only control
// Launch: pm2 start ecosystem.config.js
// Stop:   pm2 stop all
// Logs:   pm2 logs
"use strict";

module.exports = {
  apps: [
    {
      name: "baseline_ml",
      script: "src/server.js",
      interpreter: "node",
      env: {
        NODE_ENV:     "production",
        PORT:         "3002",
        TICK_MS:      "1000",
        STATE_KEY:    "baseline_ml",
        BOT_NAME:     "baseline_ml",
        CAPITAL_USDC: "1000",
        CAPITAL_USDT: "1000",
      },
      restart_delay:    5000,
      max_memory_restart: "512M",
    },
    {
      name: "control_rules",
      script: "src/server_control.js",
      interpreter: "node",
      env: {
        NODE_ENV:     "production",
        PORT:         "3006",
        TICK_MS:      "1000",
        STATE_KEY:    "control_rules",
        BOT_NAME:     "control_rules",
        CAPITAL_USDC: "1000",
        CAPITAL_USDT: "1000",
      },
      restart_delay:    5000,
      max_memory_restart: "512M",
    },
  ],
};
