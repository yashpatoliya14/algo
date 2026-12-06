import { describe, expect, it } from 'vitest';
import { bsPrice } from '../src/backtest/blackScholes.js';
import { runBacktest } from '../src/backtest/engine.js';
import type { Candle } from '../src/types.js';

describe('Black-Scholes', () => {
  it('satisfies put-call parity (r = 0)', () => {
    const c = bsPrice('CALL', 100_000, 102_000, 7 / 365, 0, 0.5);
    const p = bsPrice('PUT', 100_000, 102_000, 7 / 365, 0, 0.5);
    expect(c - p).toBeCloseTo(100_000 - 102_000, 4);
  });
});

describe('runBacktest', () => {
  it('trades a zig-zag market and produces consistent stats', () => {
    const tf = 4 * 3_600_000;
    const candles: Candle[] = [];
    let price = 100_000;
    for (let i = 0; i < 600; i++) {
      price += 600 * Math.sin(i / 12) + 50 * Math.sin(i * 1.7);
      candles.push({ time: i * (tf / 1000), open: price, high: price + 300, low: price - 300, close: price, volume: 1 });
    }
    const res = runBacktest(candles, {
      emaFast: 9, emaSlow: 15, tfMs: tf, minRR: 1, tpPct: 0.7, slPct: 0, maxStrikeSteps: 8,
      strikeStep: 500, dteDays: 7, iv: 0.5, riskFree: 0, halfSpreadPct: 0.02,
      expiryExitMinutes: 60, contractValue: 0.001, contracts: 1,
    });
    expect(res.signals).toBeGreaterThan(5);
    expect(res.stats.trades).toBeGreaterThan(0);
    for (const t of res.trades) {
      expect(t.rr).toBeGreaterThanOrEqual(1);
      expect(t.exitTime).toBeGreaterThan(t.entryTime);
    }
    const sum = res.trades.reduce((a, t) => a + t.pnlUsd, 0);
    expect(res.stats.totalPnlUsd).toBeCloseTo(sum);
  });
});
