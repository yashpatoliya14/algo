import { ema } from '../indicators/ema.js';
import { supertrend, type Trend } from '../indicators/supertrend.js';
import type { Candle, Signal } from '../types.js';

export interface FlipResult {
  signal: Signal | null;
  trend: Trend | null;
  line: number;
}

/**
 * Checks whether the LAST candle (the last closed one) flipped the Supertrend.
 * BUY = trend turned UP;  SELL = trend turned DOWN.
 */
export function detectFlip(candles: Candle[], atrPeriod: number, factor: number): FlipResult {
  const st = supertrend(candles, atrPeriod, factor);
  const n = candles.length;
  const now = st.trend[n - 1] ?? null;
  const prev = st.trend[n - 2] ?? null;
  const line = st.line[n - 1] ?? NaN;
  if (!now || !prev) return { signal: null, trend: now, line };
  const signal: Signal | null = prev === now ? null : now === 'UP' ? 'BUY' : 'SELL';
  return { signal, trend: now, line };
}

export interface EmaCross {
  /** UP = fast EMA crossed above the slow one on the last candle; DOWN = crossed below; null = no cross. */
  cross: Trend | null;
  fast: number;
  slow: number;
}

/** EMA(fast) / EMA(slow) crossover on the LAST candle (the last closed one). */
export function detectEmaCross(candles: Candle[], fastPeriod: number, slowPeriod: number): EmaCross {
  const closes = candles.map((c) => c.close);
  const f = ema(closes, fastPeriod);
  const s = ema(closes, slowPeriod);
  const n = candles.length;
  const fast = f[n - 1] ?? NaN;
  const slow = s[n - 1] ?? NaN;
  const pf = f[n - 2] ?? NaN;
  const ps = s[n - 2] ?? NaN;
  if ([fast, slow, pf, ps].some(Number.isNaN)) return { cross: null, fast, slow };
  const cross: Trend | null = pf <= ps && fast > slow ? 'UP' : pf >= ps && fast < slow ? 'DOWN' : null;
  return { cross, fast, slow };
}

/**
 * Entry rule: an EMA crossover on the entry timeframe (15m) in the SAME direction as the
 * Supertrend of the trend timeframe (1h). Cross UP + Supertrend UP = BUY, cross DOWN + Supertrend DOWN = SELL.
 * A Supertrend flip alone, or a cross against the Supertrend, gives no signal.
 */
export function entrySignal(cross: Trend | null, trend: Trend | null): Signal | null {
  if (!cross || cross !== trend) return null;
  return cross === 'UP' ? 'BUY' : 'SELL';
}
