import { describe, expect, it } from 'vitest';
import { atr, supertrend } from '../src/indicators/supertrend.js';
import { ema } from '../src/indicators/ema.js';
import { detectEmaCross, detectFlip, entrySignal } from '../src/strategy/supertrendSignal.js';
import type { Candle } from '../src/types.js';

const bar = (i: number, close: number, range = 10): Candle => ({
  time: i * 3600,
  open: close,
  high: close + range / 2,
  low: close - range / 2,
  close,
  volume: 1,
});

describe('atr', () => {
  it('seeds with the SMA of true ranges, then Wilder-smooths', () => {
    const c = [bar(0, 100, 10), bar(1, 100, 20), bar(2, 100, 30), bar(3, 100, 10)];
    const a = atr(c, 3);
    expect(a[1]).toBeNaN();
    expect(a[2]).toBeCloseTo(20); // (10 + 20 + 30) / 3
    expect(a[3]).toBeCloseTo((20 * 2 + 10) / 3);
  });

  it('true range includes the gap from the previous close', () => {
    const c = [bar(0, 100, 2), { ...bar(1, 120, 2) }];
    expect(atr(c, 1)[1]).toBeCloseTo(21); // high 121 − prev close 100
  });
});

describe('supertrend', () => {
  const up = Array.from({ length: 40 }, (_, i) => bar(i, 100 + i * 5));
  const down = Array.from({ length: 40 }, (_, i) => bar(40 + i, 295 - i * 8));

  it('turns UP in a steady rise, with the line under price', () => {
    const st = supertrend(up, 10, 3);
    expect(st.trend[39]).toBe('UP');
    expect(st.line[39]).toBeLessThan(up[39]!.low);
  });

  it('flips DOWN after a sharp fall, with the line above price', () => {
    const st = supertrend([...up, ...down], 10, 3);
    expect(st.trend[79]).toBe('DOWN');
    expect(st.line[79]).toBeGreaterThan(down[39]!.high);
  });

  it('the lower band never falls while the trend stays UP', () => {
    const st = supertrend(up, 10, 3);
    for (let i = 20; i < 40; i++) expect(st.line[i]!).toBeGreaterThanOrEqual(st.line[i - 1]!);
  });

  it('detectFlip reports a signal only on the flip candle', () => {
    const all = [...up, ...down];
    const st = supertrend(all, 10, 3);
    const flipAt = st.trend.findIndex((t, i) => i > 40 && t === 'DOWN');
    expect(detectFlip(all.slice(0, flipAt + 1), 10, 3).signal).toBe('SELL');
    expect(detectFlip(all.slice(0, flipAt + 2), 10, 3).signal).toBeNull();
    expect(detectFlip(all.slice(0, flipAt), 10, 3).signal).toBeNull();
  });
});

describe('ema', () => {
  it('seeds with the SMA, then smooths with alpha = 2/(n+1) (TradingView ta.ema)', () => {
    const e = ema([1, 2, 3, 4, 5], 3);
    expect(e[1]).toBeNaN();
    expect(e[2]).toBeCloseTo(2); // (1+2+3)/3
    expect(e[3]).toBeCloseTo(0.5 * 4 + 0.5 * 2);
    expect(e[4]).toBeCloseTo(0.5 * 5 + 0.5 * 3);
  });
});

describe('EMA 9/15 cross + Supertrend entry', () => {
  // 40 bars falling, then rising: EMA9 crosses above EMA15 once, a few bars into the rise.
  const vee = [...Array.from({ length: 40 }, (_, i) => 200 - i), ...Array.from({ length: 20 }, (_, i) => 161 + i * 3)].map(
    (c, i) => bar(i, c),
  );
  const crossAt = vee.findIndex((_, i) => i > 0 && detectEmaCross(vee.slice(0, i + 1), 9, 15).cross === 'UP');

  it('reports the cross only on the candle where EMA fast crosses EMA slow', () => {
    expect(crossAt).toBeGreaterThan(40);
    const x = detectEmaCross(vee.slice(0, crossAt + 1), 9, 15);
    expect(x.fast).toBeGreaterThan(x.slow);
    expect(detectEmaCross(vee.slice(0, crossAt), 9, 15).cross).toBeNull();
    expect(detectEmaCross(vee.slice(0, crossAt + 2), 9, 15).cross).toBeNull();
    expect(detectEmaCross(vee.slice(0, 40), 9, 15).cross).toBeNull(); // falling: fast stays below
  });

  it('a falling market crossing back gives a DOWN cross', () => {
    const back = [...vee, ...Array.from({ length: 20 }, (_, i) => bar(60 + i, 218 - i * 4))];
    const downAt = back.findIndex((_, i) => i > 60 && detectEmaCross(back.slice(0, i + 1), 9, 15).cross === 'DOWN');
    expect(downAt).toBeGreaterThan(60);
  });

  it('enters only when the cross and the Supertrend point the same way', () => {
    expect(entrySignal('UP', 'UP')).toBe('BUY');
    expect(entrySignal('DOWN', 'DOWN')).toBe('SELL');
    expect(entrySignal('UP', 'DOWN')).toBeNull(); // cross against the trend
    expect(entrySignal('DOWN', 'UP')).toBeNull();
    expect(entrySignal(null, 'UP')).toBeNull(); // Supertrend alone never enters
    expect(entrySignal('UP', null)).toBeNull();
  });
});
