import { describe, expect, it } from 'vitest';
import { breakEvenStop, breakEvens, payoffAt, type PayoffLeg } from '../src/strategy/payoff.js';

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

  it('100-point buffer: covered call stop 100 below the break-even, covered put stop 100 above', () => {
    expect(breakEvenStop(coveredCall(50_000, 50_000, 700), 0, 'LONG', 50_000, 100)).toBeCloseTo(49_200);
    const put: PayoffLeg[] = [
      { kind: 'FUTURE', side: 'SELL', price: 50_000, qty: 0.001 },
      { kind: 'PUT', side: 'SELL', price: 650, strike: 50_000, qty: 0.001 },
    ];
    expect(breakEvenStop(put, 0, 'SHORT', 50_000, 100)).toBeCloseTo(50_750);
  });
});
