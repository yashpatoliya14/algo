import { describe, expect, it } from 'vitest';
import { nextExpiry, runSupertrendBacktest, type StBacktestParams } from '../src/backtest/supertrendEngine.js';
import type { Candle } from '../src/types.js';

const H = 3_600_000;
const p: StBacktestParams = {
  atrPeriod: 10,
  factor: 3,
  tfMs: H,
  useOption: true,
  useBreakEvenStop: true,
  stopBufferPoints: 0,
  roll: true,
  strikeStep: 200,
  strikeSteps: 1,
  iv: 0.6,
  halfSpreadPct: 0.01,
  futFeePct: 0,
  optFeePct: 0,
  minMinutesToExpiry: 60,
  rollMinutes: 10,
  expiryHourUtc: 12,
  qty: 0.001,
};

// Zig-zag market: 60 h up, 60 h down, repeated, so the Supertrend flips several times.
const candles: Candle[] = Array.from({ length: 480 }, (_, i) => {
  const leg = Math.floor(i / 60);
  const x = i % 60;
  const close = 50_000 + (leg % 2 === 0 ? x : 60 - x) * 60;
  return { time: (Date.UTC(2026, 0, 1) + i * H) / 1000, open: close, high: close + 40, low: close - 40, close, volume: 1 };
});

describe('supertrend backtest', () => {
  it('next daily expiry respects the minimum time left', () => {
    expect(nextExpiry(Date.UTC(2026, 0, 1, 10), 12, 60 * 60_000)).toBe(Date.UTC(2026, 0, 1, 12));
    expect(nextExpiry(Date.UTC(2026, 0, 1, 11, 30), 12, 60 * 60_000)).toBe(Date.UTC(2026, 0, 2, 12));
  });

  it('trades both directions, rolls options, and its P&L adds up', () => {
    const r = runSupertrendBacktest(candles, p);
    expect(r.flips).toBeGreaterThanOrEqual(6);
    expect(new Set(r.trades.map((t) => t.direction))).toEqual(new Set(['LONG', 'SHORT']));
    expect(r.trades.some((t) => t.rolls > 0)).toBe(true);
    expect(r.stats.totalPnlUsd).toBeCloseTo(r.trades.reduce((a, t) => a + t.pnlUsd, 0));
    for (const t of r.trades) {
      if (t.direction === 'LONG') expect(t.stopAtEntry!).toBeLessThan(t.entryPrice);
      else expect(t.stopAtEntry!).toBeGreaterThan(t.entryPrice);
    }
  });

  it('future only, no stop: P&L is just the price moves between flips', () => {
    const r = runSupertrendBacktest(candles, { ...p, useOption: false, useBreakEvenStop: false });
    const sum = r.trades.reduce((a, t) => a + (t.direction === 'LONG' ? 1 : -1) * (t.exitPrice - t.entryPrice) * p.qty, 0);
    expect(r.stats.totalPnlUsd).toBeCloseTo(sum);
    expect(r.trades.every((t) => t.premiumUsd === 0)).toBe(true);
  });
});
