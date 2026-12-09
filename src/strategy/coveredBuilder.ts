import type { OptionQuote, OptionType, Signal } from '../types.js';
import { liquidityIssue } from './spreadBuilder.js';

export interface ShortOptionParams {
  /** 0 = ATM, 1 = one strike out of the money, … (calls go up, puts go down). */
  strikeSteps: number;
  /** Skip expiries with less than this many minutes left (too close to settlement to trade). */
  minMinutesToExpiry: number;
  maxBidAskPct: number;
  minOi: number;
}

export type PickResult = { ok: true; option: OptionQuote } | { ok: false; reason: string };

/** BUY → sell a call (covered by the long future);  SELL → sell a put (covered by the short future). */
export const optionTypeFor = (signal: Signal): OptionType => (signal === 'BUY' ? 'CALL' : 'PUT');

/** The "0DTE" expiry: the nearest one with at least `minMinutes` left (BTC options expire daily). */
export function nearestExpiry(chain: OptionQuote[], nowMs: number, minMinutes: number): Date | null {
  const minMs = nowMs + minMinutes * 60_000;
  const t = chain.map((q) => q.expiry.getTime()).filter((x) => x >= minMs);
  return t.length ? new Date(Math.min(...t)) : null;
}

/** Picks the option to sell: nearest expiry, ATM ± `strikeSteps` strikes out of the money, liquid. */
export function pickShortOption(
  signal: Signal,
  chain: OptionQuote[],
  spot: number,
  nowMs: number,
  p: ShortOptionParams,
): PickResult {
  const expiry = nearestExpiry(chain, nowMs, p.minMinutesToExpiry);
  if (!expiry) return { ok: false, reason: `no expiry with >= ${p.minMinutesToExpiry} min left` };
  const type = optionTypeFor(signal);
  const opts = chain
    .filter((q) => q.type === type && q.expiry.getTime() === expiry.getTime())
    .sort((a, b) => a.strike - b.strike);
  if (!opts.length) return { ok: false, reason: `no ${type} strikes for ${expiry.toISOString()}` };

  let atm = 0;
  for (let i = 1; i < opts.length; i++) {
    if (Math.abs(opts[i]!.strike - spot) < Math.abs(opts[atm]!.strike - spot)) atm = i;
  }
  const option = opts[atm + (type === 'CALL' ? 1 : -1) * p.strikeSteps];
  if (!option) return { ok: false, reason: `no ${type} ${p.strikeSteps} strike(s) from ATM ${opts[atm]!.strike}` };
  const issue = liquidityIssue(option, p);
  if (issue) return { ok: false, reason: `${option.symbol} not tradable: ${issue}` };
  return { ok: true, option };
}

/** Option contracts that cover `futureContracts` (same amount of underlying on both legs). */
export function coveringContracts(futureContracts: number, futureCv: number, optionCv: number): number {
  return Math.round((futureContracts * futureCv) / optionCv);
}
