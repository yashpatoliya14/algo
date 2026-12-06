import { describe, expect, it } from 'vitest';
import { buildSpread, liquidityIssue, selectExpiry } from '../src/strategy/spreadBuilder.js';
import type { OptionQuote, OptionType } from '../src/types.js';

const expiry = new Date('2026-12-26T12:00:00Z');
const q = (type: OptionType, strike: number, bid: number, ask: number, exp = expiry): OptionQuote => ({
  symbol: `${type[0]}-BTC-${strike}`,
  productId: strike,
  type,
  strike,
  expiry: exp,
  bid,
  ask,
  mark: (bid + ask) / 2,
  oi: 100,
});

const params = { minRR: 1, maxStrikeSteps: 5, maxBidAskPct: 0.5, minOi: 0 };

describe('buildSpread', () => {
  // spot 100_000, strikes every 1000
  const calls = [
    q('CALL', 99000, 2900, 3000),
    q('CALL', 100000, 2300, 2400), // ATM
    q('CALL', 101000, 1800, 1900), // debit 600, width 1000 → R:R 0.67 ✖
    q('CALL', 102000, 1350, 1450), // debit 1050, width 2000 → R:R 0.90 ✖
    q('CALL', 103000, 1000, 1100), // debit 1400, width 3000 → R:R 1.14 ✔
    q('CALL', 104000, 700, 800),
  ];
  const puts = [
    q('PUT', 97000, 1000, 1100), // debit 1400, width 3000 → 1.14 ✔
    q('PUT', 98000, 1350, 1450),
    q('PUT', 99000, 1800, 1900),
    q('PUT', 100000, 2300, 2400), // ATM
    q('PUT', 101000, 2900, 3000),
  ];

  it('bull call: buys ATM call, sells first OTM call meeting R:R >= 1', () => {
    const r = buildSpread('BUY', [...calls, ...puts], 100_100, params);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.candidate.type).toBe('BULL_CALL');
    expect(r.candidate.long.strike).toBe(100000);
    expect(r.candidate.short.strike).toBe(103000);
    expect(r.candidate.debit).toBe(1400);
    expect(r.candidate.rr).toBeCloseTo(1600 / 1400);
    expect(r.tried).toHaveLength(3);
  });

  it('bear put: buys ATM put, sells lower strike put', () => {
    const r = buildSpread('SELL', [...calls, ...puts], 99_900, params);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.candidate.type).toBe('BEAR_PUT');
    expect(r.candidate.long.strike).toBe(100000);
    expect(r.candidate.short.strike).toBe(97000);
    expect(r.candidate.rr).toBeGreaterThanOrEqual(1);
  });

  it('skips the trade when no strike reaches the R:R', () => {
    const r = buildSpread('BUY', calls, 100_000, { ...params, minRR: 5 });
    expect(r.ok).toBe(false);
  });

  it('rejects illiquid strikes', () => {
    expect(liquidityIssue(q('CALL', 1, 0, 10), params)).toMatch(/no bid/);
    expect(liquidityIssue(q('CALL', 1, 10, 100), params)).toMatch(/too wide/);
    expect(liquidityIssue(q('CALL', 1, 100, 105), params)).toBeNull();
  });
});

describe('selectExpiry', () => {
  it('picks the nearest expiry with enough time left', () => {
    const now = Date.parse('2026-12-06T00:00:00Z');
    const chain = [
      q('CALL', 1, 1, 1, new Date('2026-12-07T12:00:00Z')), // 36h → too soon
      q('CALL', 1, 1, 1, new Date('2026-12-09T12:00:00Z')), // 84h ✔
      q('CALL', 1, 1, 1, new Date('2026-12-26T12:00:00Z')),
    ];
    expect(selectExpiry(chain, now, 48)?.toISOString()).toBe('2026-12-09T12:00:00.000Z');
    expect(selectExpiry(chain, now, 10_000)).toBeNull();
  });
});
