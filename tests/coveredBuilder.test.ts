import { describe, expect, it } from 'vitest';
import { coveringContracts, liquidityIssue, nearestExpiry, pickShortOption } from '../src/strategy/coveredBuilder.js';
import type { OptionQuote } from '../src/types.js';

const now = Date.UTC(2026, 11, 9, 15, 0);
const today = new Date(Date.UTC(2026, 11, 9, 12)); // already expired at `now`
const tomorrow = new Date(Date.UTC(2026, 11, 10, 12));
const q = (type: 'CALL' | 'PUT', strike: number, expiry: Date, bid = 100, ask = 102): OptionQuote => ({
  symbol: `${type[0]}-BTC-${strike}-${expiry.getUTCDate()}`,
  productId: strike,
  type,
  strike,
  expiry,
  bid,
  ask,
  mark: (bid + ask) / 2,
  oi: 5,
});
const chain = [49_800, 50_000, 50_200, 50_400].flatMap((k) => [
  q('CALL', k, tomorrow),
  q('PUT', k, tomorrow),
  q('CALL', k, today),
]);
const params = { strikeSteps: 1, minMinutesToExpiry: 60, maxBidAskPct: 0.25, minOi: 0 };

describe('short option picker', () => {
  it('0DTE = nearest expiry still at least minMinutes away', () => {
    expect(nearestExpiry(chain, now, 60)).toEqual(tomorrow);
    expect(nearestExpiry(chain, Date.UTC(2026, 11, 10, 11, 30), 60)).toBeNull();
  });

  it('BUY sells a call N strikes above ATM; SELL sells a put N strikes below', () => {
    const buy = pickShortOption('BUY', chain, 50_030, now, params);
    const sell = pickShortOption('SELL', chain, 50_030, now, params);
    expect(buy.ok && buy.option.type === 'CALL' && buy.option.strike).toBe(50_200);
    expect(sell.ok && sell.option.type === 'PUT' && sell.option.strike).toBe(49_800);
    const atm = pickShortOption('BUY', chain, 50_030, now, { ...params, strikeSteps: 0 });
    expect(atm.ok && atm.option.strike).toBe(50_000);
  });

  it('skips illiquid strikes and running off the chain', () => {
    const wide = chain.map((o) => (o.strike === 50_200 ? { ...o, bid: 10, ask: 100 } : o));
    expect(pickShortOption('BUY', wide, 50_030, now, params).ok).toBe(false);
    expect(pickShortOption('BUY', chain, 50_030, now, { ...params, strikeSteps: 5 }).ok).toBe(false);
  });

  it('option contracts cover the same amount of BTC as the future', () => {
    expect(coveringContracts(3, 0.001, 0.001)).toBe(3);
    expect(coveringContracts(1, 0.01, 0.001)).toBe(10);
  });
});

describe('liquidityIssue', () => {
  it('rejects illiquid strikes', () => {
    expect(liquidityIssue(q('CALL', 1, tomorrow, 0, 10), params)).toMatch(/no bid/);
    expect(liquidityIssue(q('CALL', 1, tomorrow, 10, 100), params)).toMatch(/too wide/);
    expect(liquidityIssue(q('CALL', 1, tomorrow, 100, 105), params)).toBeNull();
  });
});
