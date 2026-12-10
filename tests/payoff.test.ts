import { describe, expect, it } from 'vitest';
import type { CoveredPosition } from '../src/types.js';
import { breakEvenStop, breakEvens, maxProfit, payoffAt, takeProfitUsd, type PayoffLeg } from '../src/strategy/payoff.js';

const q = 0.001; // one Delta BTC contract
const coveredCall = (fut: number, k: number, prem: number): PayoffLeg[] => [
  { kind: 'FUTURE', side: 'BUY', price: fut, qty: q },
  { kind: 'CALL', side: 'SELL', price: prem, strike: k, qty: q },
];
const coveredPut = (fut: number, k: number, prem: number): PayoffLeg[] => [
  { kind: 'FUTURE', side: 'SELL', price: fut, qty: q },
  { kind: 'PUT', side: 'SELL', price: prem, strike: k, qty: q },
];

describe('payoff and break-even', () => {
  it('long future + short call: break-even = entry − premium, profit capped above the strike', () => {
    const legs = coveredCall(50_000, 50_200, 700);
    expect(breakEvens(legs)).toHaveLength(1);
    expect(breakEvens(legs)[0]).toBeCloseTo(49_300, 6);
    expect(breakEvenStop(legs, 0, 'LONG', 50_000)).toBeCloseTo(49_300);
    expect(payoffAt(legs, 49_300)).toBeCloseTo(0);
    expect(payoffAt(legs, 60_000)).toBeCloseTo((200 + 700) * q); // capped at strike − entry + premium
  });

  it('short future + short put: break-even = entry + premium', () => {
    const legs = coveredPut(50_000, 49_800, 650);
    expect(breakEvens(legs)).toHaveLength(1);
    expect(breakEvens(legs)[0]).toBeCloseTo(50_650, 6);
    expect(breakEvenStop(legs, 0, 'SHORT', 50_000)).toBeCloseTo(50_650);
  });

  it('booked P&L from earlier options moves the break-even', () => {
    const legs = coveredCall(50_000, 50_200, 700);
    expect(breakEvenStop(legs, 0.2, 'LONG', 50_000)).toBeCloseTo(49_100); // +$0.20 on 0.001 BTC = 200 points
    expect(breakEvenStop(legs, -0.2, 'LONG', 50_000)).toBeCloseTo(49_500);
  });

  it('future alone after an expiry: break-even = entry − booked premium', () => {
    const fut: PayoffLeg[] = [{ kind: 'FUTURE', side: 'BUY', price: 50_000, qty: q }];
    expect(breakEvenStop(fut, 0.5, 'LONG', 50_000)).toBeCloseTo(49_500);
  });

  it('no break-even on the losing side → null (the bot exits)', () => {
    // Deep ITM call sold for less than its intrinsic value: the payoff is negative everywhere.
    const legs = coveredCall(50_000, 48_000, 1_500);
    expect(breakEvenStop(legs, 0, 'LONG', 50_000)).toBeNull();
  });
});

describe('max profit and the take-profit target', () => {
  it('covered call: (strike − entry) + premium; covered put: (entry − strike) + premium', () => {
    expect(maxProfit(coveredCall(50_000, 50_200, 700))).toBeCloseTo((200 + 700) * q);
    expect(maxProfit(coveredCall(50_000, 50_000, 700))).toBeCloseTo(700 * q); // ATM: the premium
    expect(maxProfit(coveredPut(50_000, 49_800, 600))).toBeCloseTo((200 + 600) * q);
    expect(maxProfit(coveredCall(50_000, 50_200, 700), 0.1)).toBeCloseTo(0.9 + 0.1); // booked P&L counts
  });

  it('unbounded (no option, or option smaller than the future) → null', () => {
    expect(maxProfit([{ kind: 'FUTURE', side: 'BUY', price: 50_000, qty: q }])).toBeNull();
    const under = coveredCall(50_000, 50_200, 700);
    under[1]!.qty = q / 2;
    expect(maxProfit(under)).toBeNull();
  });

  it('takeProfitUsd = pct × max profit; none when off or no option is open', () => {
    const pos = {
      direction: 'LONG',
      future: { side: 'BUY', size: 2, entryPrice: 50_000, contractValue: q },
      option: { type: 'CALL', side: 'SELL', size: 2, entryPrice: 700, strike: 50_200, contractValue: q },
      realizedUsd: 0,
    } as unknown as CoveredPosition;
    expect(takeProfitUsd(pos, 0.5)).toBeCloseTo(0.5 * 900 * 2 * q);
    expect(takeProfitUsd(pos, 0)).toBeNull();
    expect(takeProfitUsd({ ...pos, option: null }, 0.5)).toBeNull();
  });
});
