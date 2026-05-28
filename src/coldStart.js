"use strict";
// coldStart.js — Deterministic ML seeding from 2500 historical 1h candles
// SEED_ANCHOR_TS is fixed so two cold-starts always produce byte-identical Q-tables.
// experienceReplay() is intentionally NOT called here to preserve determinism.

const { fetchAllKlinesForPeriod } = require("./historicalSimulation");
const feeService = require("./feeService");

const SEED_ANCHOR_TS = new Date("2026-05-01T00:00:00Z").getTime();
const SEED_CANDLES   = 2500;
const SEED_START     = SEED_ANCHOR_TS - SEED_CANDLES * 3_600_000;
const SEED_END       = SEED_ANCHOR_TS;
const SEED_PAIRS     = ["BTCUSDC", "ETHUSDC", "SOLUSDC", "BNBUSDC", "XRPUSDC", "ADAUSDC"];

// ── Indicator helpers (pure, inline — not re-exported from historicalSimulation) ─

function _calcRSI(closes, period = 14) {
  if (closes.length < period + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gains += d; else losses -= d;
  }
  return 100 - 100 / (1 + gains / (losses || 1));
}

function _calcBB(closes, period = 20, mult = 2) {
  const sl = closes.slice(-period);
  if (sl.length < period) return null;
  const mean = sl.reduce((a, b) => a + b, 0) / period;
  const std  = Math.sqrt(sl.reduce((s, v) => s + (v - mean) ** 2, 0) / period);
  return { upper: mean + mult * std, lower: mean - mult * std, middle: mean, std };
}

function _calcEMA(closes, period) {
  if (!closes.length) return 0;
  const k = 2 / (period + 1);
  let ema = closes[0];
  for (let i = 1; i < closes.length; i++) ema = closes[i] * k + ema * (1 - k);
  return ema;
}

function _calcATR(candles, period = 14) {
  if (candles.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high, l = candles[i].low, pc = candles[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  return trs.slice(-period).reduce((a, b) => a + b, 0) / Math.min(period, trs.length);
}

function _detectRegime(closes) {
  if (closes.length < 50) return "LATERAL";
  const ema20 = _calcEMA(closes.slice(-20), 20);
  const ema50 = _calcEMA(closes.slice(-50), 50);
  const last  = closes[closes.length - 1];
  if (last > ema20 && ema20 > ema50) return "BULL";
  if (last < ema20 && ema20 < ema50) return "BEAR";
  return "LATERAL";
}

function _calcTrend(closes, period = 10) {
  if (closes.length < period + 1) return "flat";
  const delta = closes[closes.length - 1] - closes[closes.length - 1 - period];
  const pct   = delta / closes[closes.length - 1 - period];
  return pct > 0.005 ? "up" : pct < -0.005 ? "down" : "flat";
}

function _calcVolRatio(volumes, period = 20) {
  if (volumes.length < period + 1) return 1;
  const avg = volumes.slice(-period - 1, -1).reduce((a, b) => a + b, 0) / period;
  return avg > 0 ? volumes[volumes.length - 1] / avg : 1;
}

function _bbZoneOf(price, bb) {
  if (!bb) return "unknown";
  if (price < bb.lower)  return "below_lower";
  if (price < bb.middle) return "lower_half";
  if (price < bb.upper)  return "upper_half";
  return "above_upper";
}

// ── Reward function (mirrors engine.js recordTradeOutcome logic) ───────────────

function _calcReward(pnlDecimal, exitReason) {
  const basePnl    = Math.max(-2, Math.min(2, pnlDecimal * 20));
  const winBonus   = pnlDecimal > 0 ? 0.3 : 0;
  const stopPenalty = exitReason === "STOP" ? -0.5 : 0;
  return basePnl + winBonus + stopPenalty;
}

// ── Entry signal — mirrors multi-strategy logic from engine + backtest ─────────

function _hasEntrySignal(regime, rsi, bb, price, volumeRatio) {
  const bbZone = _bbZoneOf(price, bb);
  if (regime === "BULL"    && rsi < 40)                                   return true;
  if (regime === "LATERAL" && rsi < 35 && (bbZone === "below_lower" || bbZone === "lower_half")) return true;
  if (regime === "BEAR"    && rsi < 20 && bbZone === "below_lower")       return true;
  // Volume spike + oversold (mirrors stratVolumeSpike)
  if (volumeRatio > 1.5 && rsi < 45 && bbZone !== "above_upper")         return true;
  return false;
}

// ── Core seeding function ──────────────────────────────────────────────────────

/**
 * seedMLState(bot, { fetchFn })
 *
 * Fetches SEED_CANDLES 1h candles per pair anchored at SEED_ANCHOR_TS,
 * simulates entries/exits with ATR stop + trailing + BB/RSI target,
 * updates bot.qLearning and bot.patternMemory deterministically.
 *
 * fetchFn is injectable for tests (defaults to fetchAllKlinesForPeriod).
 * experienceReplay() is deliberately skipped to guarantee determinism.
 */
async function seedMLState(bot, { fetchFn = fetchAllKlinesForPeriod } = {}) {
  const taker = feeService.getTakerFee("BTCUSDC");

  for (const symbol of SEED_PAIRS) {
    let candles;
    try {
      candles = await fetchFn(symbol, "1h", SEED_START, SEED_END);
    } catch (e) {
      console.warn(`[coldStart] ${symbol} fetch failed:`, e.message);
      continue;
    }
    if (!candles || candles.length < 60) {
      console.warn(`[coldStart] ${symbol}: insufficient candles (${candles?.length ?? 0})`);
      continue;
    }

    const closes  = candles.map(c => c.close);
    const volumes = candles.map(c => c.volume);

    for (let i = 50; i < candles.length; i++) {
      const slice   = candles.slice(0, i + 1);
      const cl      = closes.slice(0, i + 1);
      const vol     = volumes.slice(0, i + 1);
      const price   = cl[cl.length - 1];

      const rsi         = _calcRSI(cl);
      const bb          = _calcBB(cl);
      const atr         = _calcATR(slice);
      const regime      = _detectRegime(cl);
      const trend       = _calcTrend(cl);
      const volumeRatio = _calcVolRatio(vol);

      if (!bb) continue;

      if (!_hasEntrySignal(regime, rsi, bb, price, volumeRatio)) continue;

      const atrVal    = atr || price * 0.01;
      const stopPrice = price * (1 - 0.012);        // 1.2% hard stop
      const trailPct  = 0.025;                       // 2.5% trail activation after +0.5%

      const bbZone   = _bbZoneOf(price, bb);
      const atrLevel = atrVal / price * 100;
      const entryState = bot.qLearning.encodeState({
        rsi, bbZone, regime, trend, volumeRatio,
        atrLevel, fearGreed: null,
      });

      // Simulate exit over next 24 candles
      let exitPrice  = price;
      let exitReason = "MAX";
      let peak       = price;

      const MAX_HOLD = 24;
      for (let j = 1; j <= MAX_HOLD && (i + j) < candles.length; j++) {
        const cp = closes[i + j];
        peak = Math.max(peak, cp);

        // ATR-based hard stop
        if (cp <= stopPrice) { exitPrice = cp; exitReason = "STOP"; break; }

        // Trailing stop: activate after +0.5%, trail by 2.5%
        if (cp / price - 1 > 0.005 && cp < peak * (1 - trailPct)) {
          exitPrice = cp; exitReason = "TRAIL"; break;
        }

        // BB upper + RSI > 60 target exit
        const futBB  = _calcBB(closes.slice(0, i + j + 1));
        const futRSI = _calcRSI(closes.slice(0, i + j + 1));
        if (futBB && cp > futBB.upper && futRSI > 60) {
          exitPrice = cp; exitReason = "TARGET"; break;
        }

        if (j === MAX_HOLD) exitPrice = cp;
      }

      const pnlDecimal = (exitPrice - price) / price - taker * 2;
      const pnlPct     = pnlDecimal * 100;
      const win        = pnlDecimal > 0;

      // Encode next state
      const ni     = Math.min(i + MAX_HOLD, candles.length - 1);
      const nextCl = closes.slice(0, ni + 1);
      const nextBB = _calcBB(nextCl);
      const nextState = bot.qLearning.encodeState({
        rsi:         _calcRSI(nextCl),
        bbZone:      _bbZoneOf(closes[ni], nextBB),
        regime:      _detectRegime(nextCl),
        trend:       _calcTrend(nextCl),
        volumeRatio: _calcVolRatio(volumes.slice(0, ni + 1)),
        atrLevel:    _calcATR(candles.slice(0, ni + 1)) / (closes[ni] || 1) * 100,
        fearGreed:   null,
      });

      const reward = _calcReward(pnlDecimal, exitReason);

      // Q-table update
      bot.qLearning._initState(entryState);
      bot.qLearning._initState(nextState);
      bot.qLearning.update(entryState, "BUY", reward, nextState);

      // PatternMemory update
      bot.patternMemory.recordTrade(symbol, {
        rsiEntry:   rsi,
        bbEntry:    bb,
        entryPrice: price,
        regime,
        pnlPct,
        win,
      });
    }

    console.log(`[coldStart] ${symbol}: seeded from ${candles.length} candles`);
  }

  console.log(`[coldStart] done — Q-table states: ${Object.keys(bot.qLearning.Q).length}`);
}

module.exports = { seedMLState, SEED_ANCHOR_TS, SEED_START, SEED_END, SEED_PAIRS };
