import { describe, expect, it } from 'vitest';
import { checkExit, riskLevels, spreadValue } from '../src/strategy/exitRules.js';
import type { OptionQuote } from '../src/types.js';

describe('riskLevels', () => {
  it('computes max profit, R:R and the 70% take-profit level', () => {
    const lv = riskLevels(400, 1000, 0.7, 0);
    expect(lv.maxProfit).toBe(600);
    expect(lv.maxLoss).toBe(400);
    expect(lv.rr).toBe(1.5);
    expect(lv.tpValue).toBe(400 + 0.7 * 600); // 820
    expect(lv.slValue).toBeNull();
    expect(riskLevels(400, 1000, 0.7, 0.5).slValue).toBe(200);
  });
});

describe('checkExit', () => {
  const pos = { netDebit: 400, maxProfit: 600, tpValue: 820, slValue: 200, expiry: '2026-12-26T12:00:00Z' };
  const now = Date.parse('2026-12-20T00:00:00Z');

  it('take profit at 70% of max profit', () => {
    const r = checkExit(pos, 820, now, 60);
    expect(r).toMatchObject({ exit: true, reason: 'TAKE_PROFIT', pnlPerUnit: 420 });
    expect(r.pctOfMaxProfit).toBeCloseTo(0.7);
  });
  it('holds below TP', () => expect(checkExit(pos, 700, now, 60).exit).toBe(false));
  it('stop loss', () => expect(checkExit(pos, 150, now, 60).reason).toBe('STOP_LOSS'));
  it('expiry exit', () => {
    expect(checkExit(pos, 500, Date.parse('2026-12-26T11:30:00Z'), 60).reason).toBe('EXPIRY');
  });
});

describe('spreadValue', () => {
  const mk = (bid: number, ask: number, mark: number) => ({ bid, ask, mark }) as OptionQuote;
  const long = mk(900, 1000, 950);
  const short = mk(300, 400, 340);
  it('mid / mark / bidask', () => {
    expect(spreadValue(long, short, 'mid')).toBe(950 - 350);
    expect(spreadValue(long, short, 'mark')).toBe(610);
    expect(spreadValue(long, short, 'bidask')).toBe(500);
  });
});
