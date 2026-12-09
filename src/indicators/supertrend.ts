import type { Candle } from '../types.js';

export type Trend = 'UP' | 'DOWN';

/**
 * Average True Range with Wilder's smoothing (RMA), seeded with the SMA of the first `period`
 * true ranges: the same as TradingView's ta.atr. Indexes before the seed are NaN.
 */
export function atr(candles: Candle[], period: number): number[] {
  if (period < 1) throw new Error('ATR period must be >= 1');
  const out = new Array<number>(candles.length).fill(NaN);
  if (candles.length < period) return out;

  const tr = candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prevClose = candles[i - 1]!.close;
    return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
  let prev = 0;
  for (let i = 0; i < period; i++) prev += tr[i]!;
  prev /= period;
  out[period - 1] = prev;
  for (let i = period; i < candles.length; i++) {
    prev = (prev * (period - 1) + tr[i]!) / period;
    out[i] = prev;
  }
  return out;
}

export interface SupertrendSeries {
  /** Supertrend line: the lower band in an uptrend, the upper band in a downtrend. */
  line: number[];
  trend: (Trend | null)[];
}

/**
 * Supertrend, a line-for-line port of TradingView's built-in ta.supertrend(factor, atrPeriod):
 *   bands = hl2 ± factor × ATR, each band only tightens until price closes through it,
 *   trend flips UP when close breaks above the upper band and DOWN when it breaks below the lower band.
 */
export function supertrend(candles: Candle[], atrPeriod: number, factor: number): SupertrendSeries {
  const n = candles.length;
  const a = atr(candles, atrPeriod);
  const line = new Array<number>(n).fill(NaN);
  const trend = new Array<Trend | null>(n).fill(null);

  let prevUpper = NaN;
  let prevLower = NaN;
  let prevLine = NaN;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(a[i]!)) continue;
    const c = candles[i]!;
    const hl2 = (c.high + c.low) / 2;
    let upper = hl2 + factor * a[i]!;
    let lower = hl2 - factor * a[i]!;
    const prevClose = i > 0 ? candles[i - 1]!.close : NaN;

    // nz(band[1]) is 0 on the first bar: the raw band is kept.
    if (!Number.isNaN(prevLower) && !(lower > prevLower || prevClose < prevLower)) lower = prevLower;
    if (!Number.isNaN(prevUpper) && !(upper < prevUpper || prevClose > prevUpper)) upper = prevUpper;

    let t: Trend;
    if (Number.isNaN(prevLine)) t = 'DOWN'; // TradingView starts in the downtrend state
    else if (prevLine === prevUpper) t = c.close > upper ? 'UP' : 'DOWN';
    else t = c.close < lower ? 'DOWN' : 'UP';

    line[i] = t === 'UP' ? lower : upper;
    trend[i] = t;
    prevUpper = upper;
    prevLower = lower;
    prevLine = line[i]!;
  }
  return { line, trend };
}
