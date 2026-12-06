import { describe, expect, it } from 'vitest';
import { ema } from '../src/indicators/ema.js';

describe('ema', () => {
  it('is NaN before the seed and SMA-seeded', () => {
    const out = ema([1, 2, 3, 4], 3);
    expect(out[0]).toBeNaN();
    expect(out[1]).toBeNaN();
    expect(out[2]).toBe(2);
    expect(out[3]).toBe(3); // 0.5*4 + 0.5*2
  });

  it('equals the value for a constant series', () => {
    expect(ema(Array(30).fill(7), 9).at(-1)).toBeCloseTo(7);
  });

  it('lags a linear series by (period-1)/2', () => {
    const vals = Array.from({ length: 100 }, (_, i) => i);
    expect(ema(vals, 9).at(-1)).toBeCloseTo(99 - 4, 6);
  });
});
