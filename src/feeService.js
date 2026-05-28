// feeService.js — singleton for real-time fee resolution with 24h cache and BNB discount
"use strict";

const crypto = require("crypto");

const FALLBACK_TAKER = 0.00075;
const FALLBACK_MAKER = 0.00075;
const TTL_MS = 24 * 60 * 60 * 1000;

let _takerFee = FALLBACK_TAKER;
let _makerFee = FALLBACK_MAKER;
let _cachedAt = 0;

async function _binanceFetch(path, params, apiKey, apiSecret) {
  const qs = new URLSearchParams({ ...params, timestamp: Date.now().toString() }).toString();
  const sig = crypto.createHmac("sha256", apiSecret).update(qs).digest("hex");
  const url = `https://api.binance.com${path}?${qs}&signature=${sig}`;
  const res = await fetch(url, {
    headers: { "X-MBX-APIKEY": apiKey },
    signal: AbortSignal.timeout(8000),
  });
  return res.json();
}

async function init() {
  const apiKey = process.env.BINANCE_API_KEY;
  const apiSecret = process.env.BINANCE_API_SECRET;

  if (!apiKey || !apiSecret) {
    console.warn("[feeService] No credentials — fallback fee:", FALLBACK_TAKER);
    return;
  }

  try {
    const [tradeFeeData, accountData] = await Promise.all([
      _binanceFetch("/sapi/v1/asset/tradeFee", { symbol: "BTCUSDC" }, apiKey, apiSecret),
      _binanceFetch("/api/v3/account", {}, apiKey, apiSecret),
    ]);

    const feeEntry = Array.isArray(tradeFeeData) ? tradeFeeData[0] : tradeFeeData;
    let taker = parseFloat(feeEntry?.takerCommission ?? feeEntry?.taker ?? NaN);
    let maker = parseFloat(feeEntry?.makerCommission ?? feeEntry?.maker ?? NaN);
    if (!isFinite(taker) || taker <= 0) taker = FALLBACK_TAKER;
    if (!isFinite(maker) || maker <= 0) maker = FALLBACK_MAKER;

    const balances = accountData?.balances ?? [];
    const bnbEntry = balances.find(b => b.asset === "BNB");
    const bnbFree = parseFloat(bnbEntry?.free ?? "0");

    if (bnbFree >= 0.01) {
      taker *= 0.75;
      maker *= 0.75;
      console.log(`[feeService] BNB discount applied (${bnbFree} BNB free) — taker:${taker} maker:${maker}`);
    } else {
      console.log(`[feeService] No BNB discount (${bnbFree} BNB free) — taker:${taker} maker:${maker}`);
    }

    _takerFee = taker;
    _makerFee = maker;
    _cachedAt = Date.now();
  } catch (e) {
    console.warn("[feeService] Init failed, using fallback:", e.message);
  }
}

function _checkRefresh() {
  if (_cachedAt > 0 && Date.now() - _cachedAt > TTL_MS) {
    _cachedAt = Date.now(); // prevent concurrent re-fires during background refresh
    init().catch(() => {});
  }
}

function getTakerFee(symbol) {
  _checkRefresh();
  return _takerFee;
}

function getMakerFee(symbol) {
  _checkRefresh();
  return _makerFee;
}

function getRoundTripFee(symbol) {
  _checkRefresh();
  return _takerFee * 2;
}

// Testing hooks — not part of the public API
const _test = {
  reset() { _takerFee = FALLBACK_TAKER; _makerFee = FALLBACK_MAKER; _cachedAt = 0; },
  setCache(fee, tsMs) { _takerFee = fee; _makerFee = fee; _cachedAt = tsMs; },
  getCachedAt() { return _cachedAt; },
};

module.exports = { init, getTakerFee, getMakerFee, getRoundTripFee, _test };
