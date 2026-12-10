import type { Side } from '../types.js';

/** One leg of a position, valued at expiry. `qty` is in units of the underlying (contracts × contract value). */
export interface PayoffLeg {
  kind: 'FUTURE' | 'CALL' | 'PUT';
  side: Side;
  /** Futures: entry price. Options: premium per unit. */
  price: number;
  strike?: number;
  qty: number;
}

/** USD P&L of one leg if the underlying settles at `s`. */
export function legPnl(leg: PayoffLeg, s: number): number {
  const sign = leg.side === 'BUY' ? 1 : -1;
  let perUnit: number;
  if (leg.kind === 'FUTURE') perUnit = s - leg.price;
  else {
    const k = leg.strike ?? NaN;
    const intrinsic = leg.kind === 'CALL' ? Math.max(s - k, 0) : Math.max(k - s, 0);
    perUnit = intrinsic - leg.price;
  }
  return sign * perUnit * leg.qty;
}

/** Total P&L at expiry: open legs plus P&L already booked (closed or expired options, fees). */
export function payoffAt(legs: PayoffLeg[], s: number, realizedUsd = 0): number {
  return legs.reduce((sum, l) => sum + legPnl(l, s), realizedUsd);
}

/**
 * Every price where the expiry payoff crosses zero, lowest first.
 * The payoff is piecewise linear with kinks only at strikes, so each segment is solved exactly.
 */
export function breakEvens(legs: PayoffLeg[], realizedUsd = 0): number[] {
  const f = (s: number) => payoffAt(legs, s, realizedUsd);
  const kinks = [...new Set(legs.filter((l) => l.kind !== 'FUTURE').map((l) => l.strike!))].sort((a, b) => a - b);
  const edges = [0, ...kinks.filter((k) => k > 0)];
  const out: number[] = [];
  const push = (x: number) => {
    if (x >= 0 && !out.some((y) => Math.abs(y - x) < 1e-9)) out.push(x);
  };

  for (let i = 0; i < edges.length - 1; i++) {
    const a = edges[i]!, b = edges[i + 1]!;
    const fa = f(a), fb = f(b);
    if (fa === 0) push(a);
    if (fa !== fb && Math.sign(fa) !== Math.sign(fb)) push(a + (fa * (b - a)) / (fa - fb));
  }
  // Past the last kink the payoff is a straight line: extend it.
  const last = edges.at(-1)!;
  const fl = f(last);
  if (fl === 0) push(last);
  const slope = f(last + 1) - fl;
  if (slope !== 0) {
    const root = last - fl / slope;
    if (root > last) push(root);
  }
  return out.sort((a, b) => a - b);
}

/**
 * Stop level = the break-even on the losing side of the trade:
 *   LONG (bullish)  → the highest break-even below `price` (price falling to it erases the profit)
 *   SHORT (bearish) → the lowest break-even above `price`
 * `bufferPoints` pushes the stop that many points further away (LONG: lower, SHORT: higher).
 * Null when there is no such break-even (the position cannot lose on that side, or never profits).
 */
export function breakEvenStop(
  legs: PayoffLeg[],
  realizedUsd: number,
  direction: 'LONG' | 'SHORT',
  price: number,
  bufferPoints = 0,
): number | null {
  const bes = breakEvens(legs, realizedUsd);
  if (direction === 'LONG') {
    const below = bes.filter((b) => b <= price);
    return below.length ? below.at(-1)! - bufferPoints : null;
  }
  const above = bes.filter((b) => b >= price);
  return above.length ? above[0]! + bufferPoints : null;
}
