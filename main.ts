// Staged core basket with slow adaptive exposure for a 72-hour hourly window.
//
// Idea: buy-and-hold is fully exposed from the first fill. This bot instead
// stages into a diversified core (62% of equity at the first checkpoint,
// gliding toward 90% by hour 66), so a falling or choppy window is met with
// cash in reserve and later, cheaper fills. Exposure then adapts slowly at
// 6-hour checkpoints: it leans up when the basket has trended up since the
// window opened (and over the last 12 hours) and leans down when it has
// trended down, bounded to [40%, 96%] -- never a crash exit, never leverage.
// Per-symbol weights start near equal and tilt mildly toward lower realized
// volatility, deeper pools, and 24-hour relative strength, capped at 23%.
// A 1.8%-of-equity minimum delta per symbol keeps checkpoint churn (and its
// 15 bps round-trip cost) from eating the staging edge. Deterministic: no
// clock, no randomness, no environment reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CHECKPOINT_HOURS = 6;
const EXPOSURE_START = 0.62;
const EXPOSURE_END = 0.9;
const EXPOSURE_MIN = 0.4;
const EXPOSURE_MAX = 0.96;
const GLIDE_HOURS = 66;
const TREND_SINCE_OPEN = 1.7;
const TREND_12H = 0.4;
const MAX_SYMBOL_WEIGHT = 0.23;
const MIN_DELTA_FRACTION = 0.018;
const INVERSE_VOL_POWER = 0.45;
const DEPTH_POWER = 0.1;
const REL_STRENGTH_POWER = 0.6;
const MAX_SLIPPAGE_BPS = 600;

const closes = new Map<string, number[]>();
let firstTradeableClose = new Map<string, number>();
let filledTrades = 0;

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function basketLogReturn(hoursBack: number): number {
  let sum = 0;
  let n = 0;
  for (const series of closes.values()) {
    if (series.length < 2) continue;
    const back = Math.min(hoursBack, series.length - 1);
    sum += Math.log(series[series.length - 1]! / series[series.length - 1 - back]!);
    n += 1;
  }
  return n === 0 ? 0 : sum / n;
}

function basketReturnSinceOpen(): number {
  let sum = 0;
  let n = 0;
  for (const [symbol, start] of firstTradeableClose) {
    const series = closes.get(symbol);
    if (!series || series.length === 0 || start <= 0) continue;
    sum += Math.log(series[series.length - 1]! / start);
    n += 1;
  }
  return n === 0 ? 0 : sum / n;
}

function realizedVol(symbol: string): number {
  const series = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i += 1) {
    rets.push(Math.log(series[i]! / series[i - 1]!));
  }
  if (rets.length < 4) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  // Shrink halfway to a typical hourly vol so a quiet day cannot dominate.
  return 0.5 * Math.sqrt(variance) + 0.5 * 0.008;
}

function depthScore(state: BarsState, symbol: string): number {
  const depth = state.depthAt(symbol);
  if (!depth || depth.length === 0) return 1;
  let inverse = 0;
  for (const hop of depth) {
    if (hop > 0n) inverse += 1 / (Number(hop) / 1e6);
  }
  return inverse > 0 ? 1 / Math.sqrt(inverse) : 1;
}

function targetWeights(state: BarsState, symbols: string[], exposure: number): Map<string, number> {
  const basket24 = basketLogReturn(24);
  const depths = symbols.map((s) => depthScore(state, s)).sort((a, b) => a - b);
  const medianDepth = depths[Math.floor(depths.length / 2)] || 1;
  const raw = new Map<string, number>();
  for (const symbol of symbols) {
    const series = closes.get(symbol) ?? [];
    const back = Math.min(24, Math.max(0, series.length - 1));
    const own24 = back > 0 ? Math.log(series[series.length - 1]! / series[series.length - 1 - back]!) : 0;
    const relStrength = clamp(own24 - basket24, -0.08, 0.08);
    const score =
      Math.pow(0.008 / realizedVol(symbol), INVERSE_VOL_POWER) *
      Math.pow(depthScore(state, symbol) / medianDepth, DEPTH_POWER) *
      Math.exp(REL_STRENGTH_POWER * relStrength);
    raw.set(symbol, score);
  }
  // Normalize to the exposure target, iteratively capping any symbol at 23%.
  const weights = new Map<string, number>(symbols.map((s) => [s, 0]));
  let remaining = exposure;
  let pool = [...symbols];
  while (pool.length > 0 && remaining > 0) {
    const total = pool.reduce((a, s) => a + (raw.get(s) ?? 0), 0);
    if (total <= 0) break;
    const capped = pool.filter((s) => (remaining * (raw.get(s) ?? 0)) / total > MAX_SYMBOL_WEIGHT);
    if (capped.length === 0) {
      for (const s of pool) weights.set(s, (remaining * (raw.get(s) ?? 0)) / total);
      break;
    }
    for (const s of capped) {
      weights.set(s, MAX_SYMBOL_WEIGHT);
      remaining -= MAX_SYMBOL_WEIGHT;
    }
    pool = pool.filter((s) => !capped.includes(s));
  }
  return weights;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const price = Number(bar.c) / 10 ** info.price_scale;
      if (!(price > 0)) continue;
      const series = closes.get(bar.symbol) ?? [];
      series.push(price);
      closes.set(bar.symbol, series);
    }
    if (state.warmingUp) return [];

    const hour = state.seq - state.warmupBars;
    if (firstTradeableClose.size === 0) {
      for (const [symbol, series] of closes) {
        if (series.length > 0) firstTradeableClose.set(symbol, series[series.length - 1]!);
      }
    }

    const symbols = state.hello.symbols
      .map((s) => s.symbol)
      .filter((s) => state.close(s) !== null);
    if (symbols.length === 0) return [];

    // Guardrail safety net: staged checkpoints normally produce far more
    // than the 8-trade minimum; if fills were rejected, top up late.
    if (hour >= 66 && filledTrades < 8) {
      const orders: OrderInput[] = [];
      for (const symbol of symbols) {
        if (filledTrades + orders.length >= 10) break;
        const room = state.weightRoom(symbol);
        const spend = room < 60_000_000n ? room : 60_000_000n;
        if (spend >= BigInt(state.hello.fees.min_notional_quote_units) && spend <= state.cash) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      if (orders.length > 0) return orders;
    }

    if (hour % CHECKPOINT_HOURS !== 0) return [];

    const glide = EXPOSURE_START + (EXPOSURE_END - EXPOSURE_START) * Math.min(1, hour / GLIDE_HOURS);
    const exposure = clamp(
      glide + TREND_SINCE_OPEN * basketReturnSinceOpen() + TREND_12H * basketLogReturn(12),
      EXPOSURE_MIN,
      EXPOSURE_MAX,
    );
    const weights = targetWeights(state, symbols, exposure);
    const equity = Number(state.equity);
    if (!(equity > 0)) return [];

    const sells: OrderInput[] = [];
    const buys: { symbol: string; spend: number }[] = [];
    for (const symbol of symbols) {
      const heldQty = state.positions.get(symbol)?.qty ?? 0n;
      const heldValue = Number(state.value(symbol, heldQty));
      const targetValue = (weights.get(symbol) ?? 0) * equity;
      const delta = targetValue - heldValue;
      if (hour > 0 && Math.abs(delta) < MIN_DELTA_FRACTION * equity) continue;
      if (delta > 0) {
        buys.push({ symbol, spend: delta });
      } else if (heldQty > 0n && heldValue > 0) {
        const sellFraction = Math.min(1, -delta / heldValue);
        const qty = (heldQty * BigInt(Math.floor(sellFraction * 1e9))) / 1_000_000_000n;
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    // Same-reply sell proceeds do not fund buys, so scale buys to cash on hand.
    const cash = Number(state.cash);
    const totalBuys = buys.reduce((a, b) => a + b.spend, 0);
    const scale = totalBuys > cash * 0.995 && totalBuys > 0 ? (cash * 0.995) / totalBuys : 1;
    const orders: OrderInput[] = [...sells];
    for (const buy of buys) {
      let spend = BigInt(Math.floor(buy.spend * scale));
      const room = state.weightRoom(buy.symbol);
      if (spend > room) spend = room;
      if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
        orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
