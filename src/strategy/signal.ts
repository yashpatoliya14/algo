import { ema } from '../indicators/ema.js';
import type { Signal } from '../types.js';

export interface CrossResult {
  signal: Signal | null;
  trend: 'BULL' | 'BEAR' | null;
  fastNow: number;
  slowNow: number;
  fastPrev: number;
  slowPrev: number;
}

/**
 * Checks whether the LAST value in `closes` (the last closed candle) produced an EMA crossover.
 * BUY  = fast crosses above slow;  SELL = fast crosses below slow.
 */
export function detectCross(closes: number[], fastPeriod: number, slowPeriod: number): CrossResult {
  const fast = ema(closes, fastPeriod);
  const slow = ema(closes, slowPeriod);
  const n = closes.length;
  const fastNow = fast[n - 1] ?? NaN;
  const slowNow = slow[n - 1] ?? NaN;
  const fastPrev = fast[n - 2] ?? NaN;
  const slowPrev = slow[n - 2] ?? NaN;

  if ([fastNow, slowNow, fastPrev, slowPrev].some(Number.isNaN)) {
    return { signal: null, trend: null, fastNow, slowNow, fastPrev, slowPrev };
  }

  let signal: Signal | null = null;
  if (fastPrev <= slowPrev && fastNow > slowNow) signal = 'BUY';
  else if (fastPrev >= slowPrev && fastNow < slowNow) signal = 'SELL';

  const trend = fastNow > slowNow ? 'BULL' : fastNow < slowNow ? 'BEAR' : null;
  return { signal, trend, fastNow, slowNow, fastPrev, slowPrev };
}
