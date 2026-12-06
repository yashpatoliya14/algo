import type { OptionQuote, Signal, SpreadType } from '../types.js';

export interface SpreadParams {
  minRR: number;
  maxStrikeSteps: number;
  maxBidAskPct: number;
  minOi: number;
}

export interface SpreadCandidate {
  type: SpreadType;
  long: OptionQuote;
  short: OptionQuote;
  /** Estimated debit = long ask − short bid (what we expect to pay). */
  debit: number;
  width: number;
  maxProfit: number;
  rr: number;
}

export interface CandidateLog {
  shortStrike: number;
  debit?: number;
  rr?: number;
  rejected?: string;
}

export type BuildResult =
  | { ok: true; candidate: SpreadCandidate; tried: CandidateLog[] }
  | { ok: false; reason: string; tried: CandidateLog[] };

export const spreadTypeFor = (signal: Signal): SpreadType => (signal === 'BUY' ? 'BULL_CALL' : 'BEAR_PUT');

/** Why a quote is not tradable, or null if it is fine. */
export function liquidityIssue(q: OptionQuote, p: Pick<SpreadParams, 'maxBidAskPct' | 'minOi'>): string | null {
  if (!(q.bid > 0) || !(q.ask > 0)) return 'no bid/ask';
  if (q.ask < q.bid) return 'crossed quote';
  const mid = (q.bid + q.ask) / 2;
  const pct = (q.ask - q.bid) / mid;
  if (pct > p.maxBidAskPct) return `bid-ask ${(pct * 100).toFixed(1)}% too wide`;
  if (q.oi < p.minOi) return `OI ${q.oi} < ${p.minOi}`;
  return null;
}

/** Nearest expiry that still has at least `minHours` left. */
export function selectExpiry(chain: OptionQuote[], nowMs: number, minHours: number): Date | null {
  const minMs = nowMs + minHours * 3_600_000;
  const expiries = [...new Set(chain.map((q) => q.expiry.getTime()))].filter((t) => t >= minMs).sort((a, b) => a - b);
  return expiries.length ? new Date(expiries[0]!) : null;
}

/**
 * Builds a debit spread for the signal:
 *   BUY  → Bull Call Spread: buy ATM call, sell a higher-strike call
 *   SELL → Bear Put Spread:  buy ATM put,  sell a lower-strike put
 * Walks the short leg further OTM one strike at a time and takes the FIRST strike whose
 * reward:risk = (width − debit) / debit is >= minRR.
 *
 * `chain` must contain a single expiry.
 */
export function buildSpread(signal: Signal, chain: OptionQuote[], spot: number, p: SpreadParams): BuildResult {
  const type = spreadTypeFor(signal);
  const optType = signal === 'BUY' ? 'CALL' : 'PUT';
  const tried: CandidateLog[] = [];

  const options = chain.filter((q) => q.type === optType).sort((a, b) => a.strike - b.strike);
  if (options.length < 2) return { ok: false, reason: `not enough ${optType} strikes in chain`, tried };

  // ATM = strike closest to spot.
  let atmIdx = 0;
  for (let i = 1; i < options.length; i++) {
    if (Math.abs(options[i]!.strike - spot) < Math.abs(options[atmIdx]!.strike - spot)) atmIdx = i;
  }
  const long = options[atmIdx]!;
  const longIssue = liquidityIssue(long, p);
  if (longIssue) return { ok: false, reason: `ATM ${optType} ${long.strike} not tradable: ${longIssue}`, tried };

  const dir = signal === 'BUY' ? 1 : -1; // calls: go up in strike, puts: go down
  for (let step = 1; step <= p.maxStrikeSteps; step++) {
    const short = options[atmIdx + dir * step];
    if (!short) break;

    const issue = liquidityIssue(short, p);
    if (issue) {
      tried.push({ shortStrike: short.strike, rejected: issue });
      continue;
    }
    const debit = long.ask - short.bid;
    const width = Math.abs(short.strike - long.strike);
    if (debit <= 0) {
      tried.push({ shortStrike: short.strike, debit, rejected: 'non-positive debit (bad quotes)' });
      continue;
    }
    const maxProfit = width - debit;
    const rr = maxProfit / debit;
    tried.push({ shortStrike: short.strike, debit, rr });
    if (rr >= p.minRR) {
      return { ok: true, candidate: { type, long, short, debit, width, maxProfit, rr }, tried };
    }
  }
  return { ok: false, reason: `no short strike within ${p.maxStrikeSteps} steps gives R:R >= ${p.minRR}`, tried };
}
