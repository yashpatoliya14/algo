/**
 * Exponential moving average, seeded with the SMA of the first `period` values
 * (same approach as TradingView's ta.ema once warmed up).
 * Returns an array of the same length; indexes before the seed are NaN.
 */
export function ema(values: number[], period: number): number[] {
  if (period < 1) throw new Error('EMA period must be >= 1');
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length < period) return out;

  const alpha = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i]!;
  let prev = seed / period;
  out[period - 1] = prev;

  for (let i = period; i < values.length; i++) {
    prev = alpha * values[i]! + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}
