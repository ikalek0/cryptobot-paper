// coldStart.test.js — 4 scenarios for deterministic ML seeding
"use strict";

const { test } = require("node:test");
const assert   = require("node:assert/strict");

const { QLearning }     = require("../src/qlearning");
const { PatternMemory } = require("../src/patternMemory");
const { seedMLState, SEED_PAIRS } = require("../src/coldStart");

// Build a minimal bot-like object with qLearning and patternMemory
function makeBot() {
  return { qLearning: new QLearning(), patternMemory: new PatternMemory() };
}

// Build deterministic fake candles for a symbol: N candles with a simple
// sawtooth price pattern so entry signals fire reliably.
function fakeCandles(n = 200) {
  const candles = [];
  let price = 100;
  for (let i = 0; i < n; i++) {
    // Slow downtrend so RSI drops and entry signals fire
    const drift = i % 30 < 15 ? -0.003 : 0.004;
    price = price * (1 + drift);
    candles.push({
      openTime:  1700000000000 + i * 3_600_000,
      open:  price * 0.999,
      high:  price * 1.005,
      low:   price * 0.995,
      close: price,
      volume: 1000 + (i % 10) * 50,
      closeTime: 1700000000000 + i * 3_600_000 + 3_599_999,
    });
  }
  return candles;
}

function makeFetchFn(candlesBySymbol) {
  return async (symbol) => candlesBySymbol[symbol] ?? [];
}

// 1 — Two independent seedings from the same deterministic data produce
//     byte-identical Q-tables and patternMemory
test("two independent seedings produce byte-identical Q-tables", async () => {
  const candles = fakeCandles(300);
  const candleMap = Object.fromEntries(SEED_PAIRS.map(s => [s, candles]));
  const fetchFn = makeFetchFn(candleMap);

  const bot1 = makeBot();
  await seedMLState(bot1, { fetchFn });

  const bot2 = makeBot();
  await seedMLState(bot2, { fetchFn });

  const q1 = JSON.stringify(bot1.qLearning.Q);
  const q2 = JSON.stringify(bot2.qLearning.Q);
  assert.equal(q1, q2, "Q-tables must be byte-identical across two seedings");

  const pm1 = JSON.stringify(bot1.patternMemory.toJSON().patterns);
  const pm2 = JSON.stringify(bot2.patternMemory.toJSON().patterns);
  assert.equal(pm1, pm2, "PatternMemory patterns must be byte-identical across two seedings");
});

// 2 — Q-table is non-empty after seeding (signals fire on realistic data)
test("Q-table is non-empty after seeding", async () => {
  const candles = fakeCandles(300);
  const candleMap = Object.fromEntries(SEED_PAIRS.map(s => [s, candles]));
  const fetchFn = makeFetchFn(candleMap);

  const bot = makeBot();
  await seedMLState(bot, { fetchFn });

  const stateCount = Object.keys(bot.qLearning.Q).length;
  assert.ok(stateCount > 0, `Q-table should have at least 1 state, got ${stateCount}`);
});

// 3 — Graceful handling when all fetches fail: Q-table stays empty, no throw
test("graceful handling when all fetches fail", async () => {
  const fetchFn = async () => { throw new Error("network down"); };

  const bot = makeBot();
  await assert.doesNotReject(
    () => seedMLState(bot, { fetchFn }),
    "seedMLState must not throw when fetch fails for all pairs",
  );

  assert.equal(Object.keys(bot.qLearning.Q).length, 0, "Q-table stays empty on total fetch failure");
});

// 4 — States where entry signals fire have positive BUY Q-values after seeding
//     (at least one BUY entry > 0 somewhere in the Q-table)
test("positive BUY Q-values exist in signaled states", async () => {
  const candles = fakeCandles(300);
  const candleMap = Object.fromEntries(SEED_PAIRS.map(s => [s, candles]));
  const fetchFn = makeFetchFn(candleMap);

  const bot = makeBot();
  await seedMLState(bot, { fetchFn });

  const positiveBuyStates = Object.values(bot.qLearning.Q).filter(v => v.BUY > 0);
  assert.ok(
    positiveBuyStates.length > 0,
    "At least one state should have a positive BUY Q-value after seeding winning trades",
  );
});
