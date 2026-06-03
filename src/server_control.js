// ─── CRYPTOBOT CONTROL — RULES-ONLY SERVER ────────────────────────────────────
// Process 2 of the ablation: pure rule-based entry decisions, no Q-table,
// no DQN, no PatternMemory, no MultiAgent. Everything else (price feed,
// trailing stop, ATR stop, position sizing, fees, PostgreSQL logging) is
// identical to the baseline ML process so the comparison is clean.
"use strict";
require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const express    = require("express");
const http       = require("http");
const { WebSocketServer, WebSocket } = require("ws");
const { CryptoBotFinal, PAIRS }      = require("./engine");
const { ensureTradeLogTable, logTrade } = require("./trade_logger");
const { saveState, loadState, getClient } = require("./database");
const { Blacklist, getTradingScore }  = require("./market");
const feeService = require("./feeService");
const tg         = require("./telegram");

const PORT      = process.env.PORT      || 3006;
const TICK_MS   = parseInt(process.env.TICK_MS || "1000");
const STATE_KEY = process.env.STATE_KEY || "control_rules";
const BOT_NAME  = process.env.BOT_NAME  || "control_rules";
const CAPITAL_USDC = parseFloat(process.env.CAPITAL_USDC || process.env.CAPITAL_USDT || "1000");

const blacklist = new Blacklist(3, 12);

const app    = express();
const server = http.createServer(app);
app.use(express.json());

// ── Minimal health / state endpoint ──────────────────────────────────────────
app.get("/api/state", (req, res) => {
  if (!bot) return res.json({ status: "booting" });
  res.json({ ...bot.getState(), rulesOnly: true, botName: BOT_NAME });
});

app.get("/healthz", (_req, res) => res.json({ ok: true, bot: BOT_NAME }));

let bot;
(async () => {
  await feeService.init();
  const saved = await loadState(STATE_KEY);
  bot = new CryptoBotFinal(saved);
  bot.mode     = "PAPER";
  bot.rulesOnly = true;   // rules-only: bypass all ML decision gating
  bot._paperMode = true;

  if (saved?.blacklistData) blacklist.restore(saved.blacklistData);
  console.log(`[CONTROL] Bot rules-only iniciado — capital: $${CAPITAL_USDC} USDC (key:${STATE_KEY})`);

  tg.notifyStartup?.(`CONTROL rules-only`);

  startLoop();
})();

async function save() {
  if (!bot) return;
  const s = bot.getState();
  s.blacklistData = blacklist.serialize();
  s.rulesOnly = true;
  await saveState(s, STATE_KEY);
}
process.on("SIGTERM", async () => { await save(); process.exit(0); });
process.on("SIGINT",  async () => { await save(); process.exit(0); });

// ── Price feed — same WebSocket stream as baseline ────────────────────────────
const symbols   = PAIRS.map(p => p.symbol.toLowerCase());
const streamUrl = `wss://stream.binance.com:9443/stream?streams=${symbols.map(s => `${s}@miniTicker`).join("/")}`;
let binanceLive = false, lastPriceTs = Date.now();

global.ohlcvCache   = global.ohlcvCache   || {};
global.candleCache  = global.candleCache  || {};
global.candleCurrent= global.candleCurrent|| {};

function connectBinance() {
  const ws = new WebSocket(streamUrl);
  ws.on("open",    () => { binanceLive = true; console.log("[CONTROL-BINANCE] ✓ Stream en vivo"); });
  ws.on("message", raw => { try {
    const data = JSON.parse(raw)?.data || JSON.parse(raw);
    if (data?.s && data?.c && bot) {
      const price = parseFloat(data.c);
      bot.updatePrice(data.s, price);
      lastPriceTs = Date.now();
    }
  } catch(e) {} });
  ws.on("close",  () => { binanceLive = false; setTimeout(connectBinance, 5000); });
  ws.on("error",  e => console.error("[CONTROL-BINANCE]", e.message));
}

let ticks = 0, lastSave = 0;
function startLoop() {
  connectBinance();

  setInterval(async () => {
    if (!bot) return;

    bot.hourMultiplier = getTradingScore().score;
    bot.blacklist = blacklist;

    const { newTrades } = bot.evaluate();
    ticks++;

    for (const trade of newTrades) {
      if (trade.type === "SELL") {
        if (trade.pnl < 0) blacklist.recordLoss(trade.symbol);
        else blacklist.recordWin(trade.symbol);

        const pnl = trade.pnl;
        if (!Number.isFinite(pnl) || pnl < -50 || pnl > 50) {
          console.warn(`[CONTROL] pnl anómalo rechazado: ${trade.symbol} pnl=${pnl}`);
          continue;
        }
        try {
          const db = await getClient();
          if (db) await logTrade(db, {
            bot: BOT_NAME, symbol: trade.symbol, strategy: trade.strategy || "RULES",
            openTs: trade.openTs || null, closeTs: Date.now(),
            entryPrice: trade.entryPrice || null, exitPrice: trade.price || null,
            pnlPct: pnl, investUsdc: trade.investUsdc || null,
            reason: trade.reason || null,
            regime: bot.marketRegime || "UNKNOWN",
            rsiAtEntry: trade.rsiAtEntry || null,
            fearGreed: bot.fearGreed || null,
            hourUtc: new Date().getUTCHours(),
          });
        } catch(e) {}
      }
    }

    // Save every 5 min
    if (Date.now() - lastSave > 300_000) { lastSave = Date.now(); save().catch(() => {}); }
  }, TICK_MS);
}

server.listen(PORT, () => console.log(`[CONTROL] Servidor escuchando en puerto ${PORT} — rulesOnly=true key=${STATE_KEY}`));

getClient().then(db => ensureTradeLogTable(db)).catch(() => {});
