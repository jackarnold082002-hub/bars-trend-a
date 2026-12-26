// Trend-and-momentum paper-trading bot for the make.fun bars-replay/v1
// harness (hourly SOL/USDC universe). Long only, fully deterministic: every
// decision is a pure function of the bars seen so far, computed in float64
// with + - * / only, so two executions of the same window agree byte for
// byte.
//
// Strategy, per symbol over its own closes (tuned on the kit's dev window:
// a slow EMA-cross version traded only ~3 times per 72 bars — under the
// 8-trade guardrail — and bled fees in the chop; this cadence is built for
// the 72-bar final window):
//   - Trend: EMA(5) vs EMA(20), seeded as the mean of the first span of
//     closes, then stepped by 2 / (span + 1) toward each new close.
//   - Momentum: the close's gain over the symbol's close 6 bars earlier.
//   - Entry: trend up AND (6-bar momentum over +0.3%, OR a pullback that
//     just reclaimed the fast EMA: the close was under EMA(5) within the
//     last 3 bars and is back above it now), on a symbol not held. If 20
//     bars pass with no trade at all, the bot buys the strongest-momentum
//     symbol whose trend is up (the guardrails ask for at least 8 trades
//     over the final window; silence is the bigger risk).
//   - Exit (whole position): trend down, or 6-bar momentum under -0.5%,
//     or the position worth 6% under its cost (stoploss), or 15% over it
//     (profit take), or held for 24 bars (time stop). The exit signal is
//     re-sent on later bars while its reason still holds, so a refused
//     fill is retried, not forgotten.
//   - Drawdown brake: if equity falls 15% under its running peak, every
//     position is sold and the bot sits in cash for 8 bars. The house
//     guardrail disqualifies drawdowns past 25%; the brake keeps a bad
//     window from ever getting near it.
//   - Sizing: equity over the slot count (universe size capped by
//     caps.max_open_positions), also capped by caps.max_weight_bps of
//     equity and by the cash this reply has not already spent. A reply
//     carries sells first, then buys in universe order, at most
//     caps.max_orders_per_bar orders, each capped at 100 bps slippage.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 5;
const SLOW_SPAN = 20;
const MOMENTUM_BARS = 6;
const ENTRY_MOMENTUM = 0.003;
const EXIT_MOMENTUM = -0.005;
const MAX_HOLD_BARS = 24;
const IDLE_BARS_BEFORE_FORCED_ENTRY = 20;
const BRAKE_BARS = 8;
/** Stoploss: position worth 47/50 of its cost (-6%). */
const STOP_NUM = 47n;
const STOP_DEN = 50n;
/** Profit take: position worth 23/20 of its cost (+15%). */
const TAKE_NUM = 23n;
const TAKE_DEN = 20n;
/** Drawdown brake: equity worth 17/20 of its peak. */
const BRAKE_NUM = 17n;
const BRAKE_DEN = 20n;
const MAX_SLIPPAGE_BPS = 100;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  closes: number[];
  /** Trend sign after the previous bar: 1 up, -1 down, 0 not seeded. */
  trend: number;
  /** Whether each of the last 3 closes sat under the fast EMA (pullback watch). */
  underFast: boolean[];
  /** Whether the latest close is back above the fast EMA. */
  aboveFast: boolean;
}

const series = new Map<string, Series>();
/** Bar index at which the currently held position was bought, per symbol. */
const boughtAtBar = new Map<string, number>();
let barsSeen = 0;
let tradesSeen = 0;
let peakEquity: bigint | null = null;
let brakeUntilBar = -1;

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_SPAN, warm: [], value: null },
      slow: { span: SLOW_SPAN, warm: [], value: null },
      closes: [],
      trend: 0,
      underFast: [],
      aboveFast: false,
    };
    series.set(bar.symbol, s);
  }
  const close = Number(bar.c);
  stepEma(s.fast, close);
  stepEma(s.slow, close);
  s.closes.push(close);
  if (s.closes.length > MOMENTUM_BARS + 1) s.closes.shift();
  if (s.fast.value !== null && s.slow.value !== null) {
    s.trend = s.fast.value > s.slow.value ? 1 : s.fast.value < s.slow.value ? -1 : s.trend;
  }
  if (s.fast.value !== null) {
    s.aboveFast = close > s.fast.value;
    s.underFast.push(close < s.fast.value);
    if (s.underFast.length > 3) s.underFast.shift();
  }
  return s;
}

/** Momentum over MOMENTUM_BARS bars for a series, or null until enough closes exist. */
function momentum(s: Series): number | null {
  if (s.closes.length <= MOMENTUM_BARS) return null;
  const then = s.closes[0];
  const now = s.closes[s.closes.length - 1];
  if (then === 0) return null;
  return now / then - 1;
}

function exitReason(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }, s: Series): boolean {
  if (s.trend <= 0 && s.fast.value !== null && s.slow.value !== null) return true;
  const m = momentum(s);
  if (m !== null && m < EXIT_MOMENTUM) return true;
  const bought = boughtAtBar.get(symbol);
  if (bought !== undefined && barsSeen - bought >= MAX_HOLD_BARS) return true;
  const value = state.value(symbol, held.qty);
  if (value * STOP_DEN <= held.cost * STOP_NUM) return true;
  if (value * TAKE_DEN >= held.cost * TAKE_NUM) return true;
  return false;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    barsSeen += 1;
    if (state.warmingUp) return [];

    if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
    const braking = peakEquity !== null && state.equity * BRAKE_DEN <= peakEquity * BRAKE_NUM;
    if (braking && brakeUntilBar < barsSeen) brakeUntilBar = barsSeen + BRAKE_BARS;
    const inBrake = barsSeen <= brakeUntilBar;

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = series.get(symbol);
      if (s === undefined) continue;
      if (inBrake || exitReason(state, symbol, held, s)) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    tradesSeen += orders.length;
    if (inBrake) return orders;

    const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    const stake = state.equity / BigInt(slots);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = slots - state.positions.size;
    let cash = state.cash;

    for (const symbol of [...boughtAtBar.keys()]) {
      if (!state.positions.has(symbol)) boughtAtBar.delete(symbol);
    }
    const candidates: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || state.positions.has(symbol)) continue;
      const s = series.get(symbol);
      if (s === undefined || s.trend <= 0) continue;
      const m = momentum(s);
      const breakout = m !== null && m > ENTRY_MOMENTUM;
      const reclaim = s.aboveFast && s.underFast.slice(0, -1).some(Boolean);
      if (breakout || reclaim) candidates.push(symbol);
    }
    if (candidates.length === 0 && tradesSeen === 0 && barsSeen > IDLE_BARS_BEFORE_FORCED_ENTRY) {
      let best: string | null = null;
      let bestM = 0;
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        const s = series.get(symbol);
        if (s === undefined || s.trend <= 0) continue;
        const m = momentum(s);
        if (m !== null && m > bestM) {
          bestM = m;
          best = symbol;
        }
      }
      if (best !== null) candidates.push(best);
    }

    for (const symbol of candidates) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      boughtAtBar.set(symbol, barsSeen);
      cash -= slice;
      room -= 1;
      tradesSeen += 1;
    }
    return orders;
  },
});
