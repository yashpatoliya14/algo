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
