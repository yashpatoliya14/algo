import { describe, expect, it } from 'vitest';
import { detectCross } from '../src/strategy/signal.js';

const down = Array.from({ length: 40 }, (_, i) => 200 - i); // falling: EMA9 below EMA15
const up = Array.from({ length: 40 }, (_, i) => 100 + i); // rising: EMA9 above EMA15

describe('detectCross', () => {
  it('BUY when EMA9 crosses above EMA15 on the last candle', () => {
    const r = detectCross([...down, 400], 9, 15);
    expect(r.fastPrev).toBeLessThan(r.slowPrev);
    expect(r.signal).toBe('BUY');
    expect(r.trend).toBe('BULL');
  });

  it('SELL when EMA9 crosses below EMA15 on the last candle', () => {
    const r = detectCross([...up, 0], 9, 15);
    expect(r.signal).toBe('SELL');
    expect(r.trend).toBe('BEAR');
  });

  it('no signal while trend just continues', () => {
    expect(detectCross(up, 9, 15).signal).toBeNull();
    expect(detectCross(down, 9, 15).signal).toBeNull();
  });

  it('no signal without enough data', () => {
    expect(detectCross([1, 2, 3], 9, 15).signal).toBeNull();
  });
});
