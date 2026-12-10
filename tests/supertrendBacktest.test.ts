import { describe, expect, it } from 'vitest';
import {
  nextExpiry,
  rollingVol,
  runSupertrendBacktest,
  trendAtEntry,
  type StBacktestParams,
} from '../src/backtest/supertrendEngine.js';
import { supertrend } from '../src/indicators/supertrend.js';
import type { Candle } from '../src/types.js';

const H = 3_600_000;
const M15 = 15 * 60_000;
const p: StBacktestParams = {
  atrPeriod: 10,
  factor: 3,
  trendTfMs: H,
  entryTfMs: M15,
  emaFast: 9,
  emaSlow: 15,
  takeProfitPct: 0.5,
  useOption: true,
  useBreakEvenStop: true,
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

// 15m zig-zag: 60 h up, 60 h down, repeated, with a 6 h wiggle so the EMAs cross inside each trend.
const t0 = Date.UTC(2026, 0, 1);
const entry: Candle[] = Array.from({ length: 480 * 4 }, (_, i) => {
  const hours = i / 4;
  const leg = Math.floor(hours / 60);
  const x = hours % 60;
  const close = 50_000 + (leg % 2 === 0 ? x : 60 - x) * 60 + 250 * Math.sin((2 * Math.PI * i) / 24);
  return { time: (t0 + i * M15) / 1000, open: close, high: close + 15, low: close - 15, close, volume: 1 };
});
/** 1h candles built from the 15m ones. */
const hourly: Candle[] = [];
for (let i = 0; i < entry.length; i += 4) {
  const g = entry.slice(i, i + 4);
  hourly.push({
    time: g[0]!.time,
    open: g[0]!.open,
    high: Math.max(...g.map((c) => c.high)),
    low: Math.min(...g.map((c) => c.low)),
    close: g.at(-1)!.close,
    volume: 4,
  });
}

describe('supertrend + EMA backtest', () => {
  it('next daily expiry respects the minimum time left', () => {
    expect(nextExpiry(Date.UTC(2026, 0, 1, 10), 12, 60 * 60_000)).toBe(Date.UTC(2026, 0, 1, 12));
    expect(nextExpiry(Date.UTC(2026, 0, 1, 11, 30), 12, 60 * 60_000)).toBe(Date.UTC(2026, 0, 2, 12));
  });

  it('each 15m candle uses the Supertrend of the last CLOSED 1h candle (no look-ahead)', () => {
    const tr = trendAtEntry(entry, hourly, p);
    const st = supertrend(hourly, p.atrPeriod, p.factor).trend;
    // 15m candles 10:00–10:45: the 10:45 one closes at 11:00, with the 10:00 hourly candle.
    const h = 100;
    const i = h * 4;
    expect(tr[i]).toBe(st[h - 1] ?? null); // 10:00–10:15 → hourly 09:00 (closed 10:00)
    expect(tr[i + 2]).toBe(st[h - 1] ?? null);
    expect(tr[i + 3]).toBe(st[h] ?? null); // closes 11:00 → hourly 10:00 has closed too
  });

  it('enters only in the Supertrend direction, takes profit, rolls, and its P&L adds up', () => {
    const r = runSupertrendBacktest(entry, hourly, p);
    const tr = trendAtEntry(entry, hourly, p);
    expect(r.signals).toBeGreaterThan(4);
    expect(new Set(r.trades.map((t) => t.direction))).toEqual(new Set(['LONG', 'SHORT']));
    for (const t of r.trades) {
      const i = entry.findIndex((c) => c.time * 1000 + M15 === t.entryTime);
      expect(tr[i]).toBe(t.direction === 'LONG' ? 'UP' : 'DOWN');
      if (t.direction === 'LONG') expect(t.stopAtEntry!).toBeLessThan(t.entryPrice);
      else expect(t.stopAtEntry!).toBeGreaterThan(t.entryPrice);
    }
    expect(r.stats.byReason.TAKE_PROFIT).toBeGreaterThan(0);
    expect(r.trades.filter((t) => t.reason === 'TAKE_PROFIT').every((t) => t.pnlUsd > 0)).toBe(true);
    expect(r.stats.totalPnlUsd).toBeCloseTo(r.trades.reduce((a, t) => a + t.pnlUsd, 0));
  });

  it('take-profit off: no TAKE_PROFIT exits', () => {
    const r = runSupertrendBacktest(entry, hourly, { ...p, takeProfitPct: 0 });
    expect(r.stats.byReason.TAKE_PROFIT).toBeUndefined();
    expect(r.trades.some((t) => t.rolls > 0)).toBe(true);
  });

  it('future only, no stop: P&L is just the price moves between signals', () => {
    const r = runSupertrendBacktest(entry, hourly, { ...p, useOption: false, useBreakEvenStop: false });
    const sum = r.trades.reduce((a, t) => a + (t.direction === 'LONG' ? 1 : -1) * (t.exitPrice - t.entryPrice) * p.qty, 0);
    expect(r.stats.totalPnlUsd).toBeCloseTo(sum);
    expect(r.trades.every((t) => t.premiumUsd === 0 && t.reason !== 'TAKE_PROFIT')).toBe(true);
  });

  describe('optional rules (my version)', () => {
    const off = { ...p, takeProfitPct: 0 };
    const run = (over: Partial<StBacktestParams>) => runSupertrendBacktest(entry, hourly, { ...off, ...over });

    it('all off: the same result as before', () => {
      const a = run({});
      const b = run({ optionTpPct: 0, crossAtrMin: 0, ivRvMin: 0, cooldownMs: 0, maxStopsPerDay: 0, exitOnTrendFlip: false, stopBufferAtr: 0 });
      expect(b.trades).toEqual(a.trades);
    });

    it('option harvest sells more options (more premium) and never closes the trade by itself', () => {
      const a = run({});
      const b = run({ optionTpPct: 0.5 });
      expect(b.trades.reduce((x, t) => x + t.rolls, 0)).toBeGreaterThan(a.trades.reduce((x, t) => x + t.rolls, 0));
      expect(b.trades.reduce((x, t) => x + t.premiumUsd, 0)).toBeGreaterThan(a.trades.reduce((x, t) => x + t.premiumUsd, 0));
      expect(b.stats.byReason.TAKE_PROFIT).toBeUndefined();
    });

    it('exit on trend flip closes trades with TREND_FLIP', () => {
      const r = run({ exitOnTrendFlip: true, useBreakEvenStop: false });
      expect(r.stats.byReason.TREND_FLIP).toBeGreaterThan(0);
    });

    it('stop buffer puts the stop beyond the break-even', () => {
      const a = run({});
      const b = run({ stopBufferAtr: 0.25 });
      const first = (r: typeof a) => r.trades.find((t) => t.direction === 'LONG')!;
      expect(first(b).entryTime).toBe(first(a).entryTime);
      expect(first(b).stopAtEntry!).toBeLessThan(first(a).stopAtEntry!);
    });

    it('entry filters only ever remove trades', () => {
      const n = run({}).trades.length;
      expect(run({ crossAtrMin: 0.25 }).trades.length).toBeLessThanOrEqual(n);
      expect(run({ crossAtrMin: 3 }).trades.length).toBeLessThan(n); // only very strong crosses
      expect(run({ cooldownMs: 3 * H }).trades.length).toBeLessThanOrEqual(n);
      expect(run({ maxStopsPerDay: 1 }).trades.length).toBeLessThanOrEqual(n);
      expect(run({ ivRvMin: 1.2, iv: 0.01 }).trades).toHaveLength(0); // options never "expensive" enough
      // Always expensive enough: no effect once a day of candles has measured the volatility (it skips before that).
      const afterDay1 = (r: { trades: { entryTime: number }[] }) => r.trades.filter((t) => t.entryTime > entry[96]!.time * 1000 + M15);
      expect(run({ ivRvMin: 1.2, iv: 5 }).trades[0]!.entryTime).toBeGreaterThan(entry[96]!.time * 1000);
      expect(afterDay1(run({ ivRvMin: 1.2, iv: 5 })).length).toBeGreaterThan(0);
    });

    it('rolling volatility: zero for a steady move, annualised for a known one', () => {
      const steady = Array.from({ length: 10 }, (_, i) => 100 * Math.exp(0.01 * i));
      expect(rollingVol(steady, 9, 5, M15)).toBeCloseTo(0);
      expect(rollingVol(steady, 3, 5, M15)).toBeNaN();
      const zig = Array.from({ length: 10 }, (_, i) => 100 * Math.exp(i % 2 ? 0.01 : 0));
      expect(rollingVol(zig, 9, 4, M15)).toBeGreaterThan(0.3);
    });
  });
});
