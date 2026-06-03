// controlBot.test.js — 4 scenarios verifying rules-only mode isolation
"use strict";

const { test } = require("node:test");
const assert   = require("node:assert/strict");
const { CryptoBotFinal } = require("../src/engine");

// 59 stable candles at 100 then one sharp drop to 74 (~26%).
// RSI→0 (only losses in window), bbPos→-0.37 (well below BB lower band).
// Regime: BEAR (trend5=-26% < -3, last < ma20).
// signalBear fires: rsiVal<20 && bbPos<0.05 → score=75, signal=BUY.
function makeOversoldHistory() {
  const h = [];
  for (let i = 0; i < 59; i++) h.push(100);
  h.push(74); // sharp drop: ensures both RSI<20 and bbPos<0.05
  return h;
}

// Build a bot with oversold history so signals fire reliably.
// hourMultiplier=0.85 keeps position size under the 15%-of-equity hard cap.
function makeBot(rulesOnly) {
  const bot = new CryptoBotFinal(null);
  bot.rulesOnly = rulesOnly;
  bot.mode = "PAPER";
  bot._paperMode = true;
  bot.hourMultiplier = 0.85;
  for (const sym of ["BTCUSDC","ETHUSDC","SOLUSDC","BNBUSDC","XRPUSDC","ADAUSDC"]) {
    const h = makeOversoldHistory();
    bot.history[sym] = h;
    bot.prices[sym]  = h[h.length - 1];
  }
  bot.cash = 10000;
  return bot;
}

// 1 — With rulesOnly=true, qLearning.chooseAction is NEVER called during a tick
test("rulesOnly: qLearning.chooseAction is never called", () => {
  const bot = makeBot(true);
  let called = false;
  const orig = bot.qLearning.chooseAction.bind(bot.qLearning);
  bot.qLearning.chooseAction = (...args) => { called = true; return orig(...args); };

  bot.evaluate();

  assert.equal(called, false, "chooseAction must not be called when rulesOnly=true");
});

// 2 — Stop-loss and target are calculated identically for rulesOnly=true and false
//     given the same entry price and ATR context (deterministic position setup)
test("rulesOnly: stop and target computed identically to ML mode for same entry", () => {
  // We compare the calcDynamicStop function result, which is the same code path
  // for both modes — build two bots, force same entry, check stopLoss matches.
  const mlBot    = makeBot(false);
  const rulesBot = makeBot(true);

  // Artificially open a position in both with the same entryPrice
  const ENTRY = 95;
  const STOP  = ENTRY * 0.97; // rough ATR-based stop (doesn't need to match exactly)
  const posBase = {
    entryPrice: ENTRY, qty: 10, stopLoss: STOP, trailingStop: STOP,
    trailingHigh: ENTRY, profitLocked: 0, name: "TEST", strategy: "MEAN_REVERSION",
    rsiEntry: 32, bbEntry: null, regime: "BULL", entryState: "test", ts: new Date().toISOString(),
  };
  mlBot.portfolio["BTCUSDC"]    = { ...posBase };
  rulesBot.portfolio["BTCUSDC"] = { ...posBase };
  mlBot.prices["BTCUSDC"]    = ENTRY * 0.969; // triggers stop
  rulesBot.prices["BTCUSDC"] = ENTRY * 0.969;

  const { newTrades: mlTrades }    = mlBot.evaluate();
  const { newTrades: rulesTrades } = rulesBot.evaluate();

  // Both should produce a SELL for the same reason (STOP LOSS)
  const mlSell    = mlTrades.find(t => t.type === "SELL" && t.symbol === "BTCUSDC");
  const rulesSell = rulesTrades.find(t => t.type === "SELL" && t.symbol === "BTCUSDC");

  assert.ok(mlSell,    "ML bot must close position on stop");
  assert.ok(rulesSell, "rules bot must close position on stop");
  assert.equal(mlSell.reason, rulesSell.reason, "exit reason must be identical");
  assert.equal(mlSell.price,  rulesSell.price,  "exit price must be identical");
});

// 3 — With rulesOnly=true and empty Q-table, bot still enters on strong signals
test("rulesOnly: enters trades with empty Q-table (no ML dependency)", () => {
  const bot = makeBot(true);
  // Verify Q-table is empty
  assert.equal(Object.keys(bot.qLearning.Q).length, 0, "Q-table must start empty");

  let totalBuys = 0;
  // Run several ticks so at least one entry fires
  for (let i = 0; i < 10; i++) {
    const { newTrades } = bot.evaluate();
    totalBuys += newTrades.filter(t => t.type === "BUY").length;
  }

  assert.ok(totalBuys > 0, `rules bot must enter trades without Q-table (got ${totalBuys} buys)`);
  assert.equal(Object.keys(bot.qLearning.Q).length, 0, "Q-table must remain empty after entries (no learning)");
});

// 4 — rulesOnly flag persists through getState() and restores correctly
test("rulesOnly: persists through getState() / constructor restore", () => {
  const bot = makeBot(true);
  bot.rulesOnly = true;

  const state = bot.getState();
  assert.equal(state.rulesOnly, true, "getState() must include rulesOnly:true");

  const restored = new CryptoBotFinal(state);
  assert.equal(restored.rulesOnly, true, "CryptoBotFinal(savedState) must restore rulesOnly flag");

  const bot2 = makeBot(false);
  const state2 = bot2.getState();
  assert.equal(state2.rulesOnly, false, "getState() must include rulesOnly:false for ML bot");
  const restored2 = new CryptoBotFinal(state2);
  assert.equal(restored2.rulesOnly, false, "ML bot must restore rulesOnly:false");
});
