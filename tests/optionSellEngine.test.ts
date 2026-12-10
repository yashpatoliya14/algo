import { describe, expect, it } from 'vitest';
import { monthlyExpiry, pickMonthlyExpiry, runOptionSellBacktest, type OsParams } from '../src/backtest/optionSellEngine.js';
import { parseKlines } from '../src/backtest/binance.js';
import type { Candle } from '../src/types.js';

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

function candles(prices: number[], spikeAt?: { i: number; high: number }): Candle[] {
  return prices.map((p, i) => {
    const prev = prices[i - 1] ?? p;
    return {
      time: (T0 + i * H) / 1000,
      open: prev,
      high: Math.max(prev, p) * 1.002 * (spikeAt?.i === i ? spikeAt.high : 1),
      low: Math.min(prev, p) * 0.998,
      close: p,
      volume: 1,
    };
  });
}
/** Steady trend with a small hourly wiggle (so volatility is never zero). */
const trend = (n: number, start: number, perBar: number) =>
  Array.from({ length: n }, (_, i) => start * Math.exp(perBar * i) * (1 + 0.002 * Math.sin(i)));

const P: OsParams = {
  atrPeriod: 10,
  factor: 3,
  tfMs: H,
  tpPct: 0.7,
  slMult: 2,
  rollDays: 15,
  expiryHourUtc: 12,
  strikeStep: 500,
  volDays: 2,
  ivMult: 1,
  ivFloor: 0.3,
  halfSpreadPct: 0.015,
  optFeePct: 0.0003,
  feeCapPct: 0.1,
  qty: 0.1,
};

describe('monthly expiry', () => {
  it('is the last Friday of the month', () => {
    expect(monthlyExpiry(2026, 5, 12)).toBe(Date.UTC(2026, 5, 26, 12)); // C-BTC-…-260626 in the video
    expect(monthlyExpiry(2026, 11, 12)).toBe(Date.UTC(2026, 11, 25, 12));
    expect(monthlyExpiry(2026, 12, 12)).toBe(Date.UTC(2027, 0, 29, 12)); // month overflow → next year
  });
  it('skips a month with too few days left', () => {
    expect(pickMonthlyExpiry(Date.UTC(2026, 5, 1), 12, 15)).toBe(Date.UTC(2026, 5, 26, 12));
    expect(pickMonthlyExpiry(Date.UTC(2026, 5, 15), 12, 15)).toBe(Date.UTC(2026, 6, 31, 12));
  });
});

describe('directional option selling backtest', () => {
  it('sells calls in a downtrend and takes profit as they decay', () => {
    const trades = runOptionSellBacktest(candles(trend(1500, 100_000, -0.0004)), P);
    expect(trades.length).toBeGreaterThan(0);
    expect(trades.every((t) => t.type === 'CALL')).toBe(true);
    expect(trades.some((t) => t.reason === 'TAKE_PROFIT')).toBe(true);
    for (const t of trades) {
      expect(t.pnlUsd).toBeCloseTo((t.premium - t.exitPrice) * P.qty - t.feesUsd, 6);
      if (t.reason === 'TAKE_PROFIT') expect(t.pnlUsd).toBeGreaterThan(0);
      expect(t.expiryMs - t.entryTime).toBeGreaterThan(P.rollDays * 86_400_000);
    }
  });

  it('sells puts in an uptrend', () => {
    const trades = runOptionSellBacktest(candles(trend(800, 60_000, 0.0004)), P);
    expect(trades.length).toBeGreaterThan(0);
    expect(trades.every((t) => t.type === 'PUT')).toBe(true);
  });

  it('stops out at 2x the premium on a spike against the call, then waits for a new trend', () => {
    const prices = trend(300, 100_000, -0.0004);
    const spike = 200;
    const trades = runOptionSellBacktest(candles(prices, { i: spike, high: 1.15 }), P);
    const sl = trades.find((t) => t.reason === 'STOP_LOSS');
    expect(sl).toBeDefined();
    expect(sl!.type).toBe('CALL');
    expect(sl!.exitTime).toBe(T0 + spike * H);
    // Filled at 2× the premium plus the half-spread: a loss a bit over one premium.
    expect(sl!.pnlUsd).toBeLessThan(-sl!.premium * P.qty);
    expect(sl!.pnlUsd).toBeGreaterThan(-1.1 * sl!.premium * P.qty - sl!.feesUsd);
    // The trend never changed after the spike (it closed back in line), so no new call was sold.
    expect(trades.filter((t) => t.entryTime > sl!.exitTime)).toHaveLength(0);
  });
});

describe('binance klines', () => {
  it('parses rows into candles', () => {
    expect(parseKlines([[1_700_000_000_000, '1', '2', '0.5', '1.5', '10', 0]])).toEqual([
      { time: 1_700_000_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
    ]);
  });
});
