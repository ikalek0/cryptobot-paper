// feeService.test.js — 6 scenarios covering real fees, fallback, cache, and TTL refresh
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const feeService = require("../src/feeService");

const FALLBACK = 0.00075;

function makeFetchMock({ taker = "0.001", maker = "0.001", bnbFree = "0.05" } = {}) {
  return async (url) => {
    if (url.includes("/sapi/v1/asset/tradeFee")) {
      return { json: async () => [{ takerCommission: taker, makerCommission: maker }] };
    }
    if (url.includes("/api/v3/account")) {
      return { json: async () => ({ balances: [{ asset: "BNB", free: bnbFree }] }) };
    }
    return { json: async () => ({}) };
  };
}

function setCredentials() {
  process.env.BINANCE_API_KEY = "test-key";
  process.env.BINANCE_API_SECRET = "test-secret";
}

function clearCredentials() {
  delete process.env.BINANCE_API_KEY;
  delete process.env.BINANCE_API_SECRET;
}

// 1 — Real fee with BNB: 25% discount applied
test("fee real con BNB — aplica descuento 25%", async () => {
  feeService._test.reset();
  setCredentials();
  global.fetch = makeFetchMock({ taker: "0.001", maker: "0.001", bnbFree: "0.05" });

  await feeService.init();
  const fee = feeService.getTakerFee("BTCUSDC");

  assert.equal(fee, 0.001 * 0.75, "taker should be 0.00075 with BNB discount");
  assert.equal(feeService.getMakerFee("BTCUSDC"), 0.001 * 0.75, "maker should also be discounted");
  assert.equal(feeService.getRoundTripFee("BTCUSDC"), fee * 2, "round-trip is 2× taker");

  clearCredentials();
  delete global.fetch;
});

// 2 — Real fee without BNB: no discount
test("fee real sin BNB — sin descuento", async () => {
  feeService._test.reset();
  setCredentials();
  global.fetch = makeFetchMock({ taker: "0.001", maker: "0.0008", bnbFree: "0.005" });

  await feeService.init();

  assert.equal(feeService.getTakerFee("BTCUSDC"), 0.001, "taker should be 0.001 without BNB discount");
  assert.equal(feeService.getMakerFee("BTCUSDC"), 0.0008, "maker should be 0.0008 without BNB discount");

  clearCredentials();
  delete global.fetch;
});

// 3 — Fallback when credentials are absent
test("fallback por credenciales ausentes", async () => {
  feeService._test.reset();
  clearCredentials();

  await feeService.init();

  assert.equal(feeService.getTakerFee("BTCUSDC"), FALLBACK, "should use fallback fee when no credentials");
  assert.equal(feeService.getMakerFee("BTCUSDC"), FALLBACK);
  assert.equal(feeService.getRoundTripFee("BTCUSDC"), FALLBACK * 2);
});

// 4 — Fallback when fetch throws
test("fallback por llamada fallida", async () => {
  feeService._test.reset();
  setCredentials();
  global.fetch = async () => { throw new Error("network error"); };

  await feeService.init();

  assert.equal(feeService.getTakerFee("BTCUSDC"), FALLBACK, "should fall back to default on network error");

  clearCredentials();
  delete global.fetch;
});

// 5 — Cache hit within TTL: fetch not called again
test("hit de cache dentro del TTL — no llama a fetch", async () => {
  feeService._test.reset();
  setCredentials();
  global.fetch = makeFetchMock({ taker: "0.001", bnbFree: "0.05" });
  await feeService.init();
  const feeAfterInit = feeService.getTakerFee("BTCUSDC");

  // Replace with a throwing mock — must NOT be invoked while cache is fresh
  global.fetch = async () => { throw new Error("fetch must not be called within TTL"); };
  const feeCached = feeService.getTakerFee("BTCUSDC");

  assert.equal(feeCached, feeAfterInit, "cached fee should be returned without calling fetch");

  clearCredentials();
  delete global.fetch;
});

// 6 — Auto-refresh after TTL expiry: fetch is called again
test("refresco tras TTL expirado — llama a fetch de nuevo", async () => {
  feeService._test.reset();
  setCredentials();

  let fetchCallCount = 0;
  global.fetch = async (url) => {
    fetchCallCount++;
    if (url.includes("/sapi/v1/asset/tradeFee")) {
      return { json: async () => [{ takerCommission: "0.0008", makerCommission: "0.0008" }] };
    }
    return { json: async () => ({ balances: [] }) };
  };

  // Simulate expired cache (25h ago)
  feeService._test.setCache(0.001, Date.now() - 25 * 3600 * 1000);

  // getTakerFee triggers _checkRefresh → fires init() synchronously up to its first await
  feeService.getTakerFee("BTCUSDC");

  assert.ok(fetchCallCount > 0, "fetch must be called when TTL has expired");

  clearCredentials();
  delete global.fetch;
});
