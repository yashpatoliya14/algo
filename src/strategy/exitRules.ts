import type { ExitReason, OptionQuote, SpreadPosition } from '../types.js';

export type PriceSource = 'mid' | 'mark' | 'bidask';

/**
 * Current value of the spread per unit.
 *  mid    – (long mid) − (short mid)
 *  mark   – exchange mark prices
 *  bidask – what you would actually get closing now: long bid − short ask (most conservative)
 */
export function spreadValue(long: OptionQuote, short: OptionQuote, source: PriceSource): number {
  const mid = (q: OptionQuote) => (q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : q.mark);
  switch (source) {
    case 'mark':
      return long.mark - short.mark;
    case 'bidask':
      return long.bid - short.ask;
    default:
      return mid(long) - mid(short);
  }
}

export interface RiskLevels {
  maxProfit: number;
  maxLoss: number;
  rr: number;
  tpValue: number;
  slValue: number | null;
}

/** TP when spread value >= debit + tpPct × maxProfit; optional SL when value <= debit × (1 − slPct). */
export function riskLevels(netDebit: number, width: number, tpPct: number, slPct: number): RiskLevels {
  const maxProfit = width - netDebit;
  return {
    maxProfit,
    maxLoss: netDebit,
    rr: maxProfit / netDebit,
    tpValue: netDebit + tpPct * maxProfit,
    slValue: slPct > 0 ? netDebit * (1 - slPct) : null,
  };
}

export interface ExitCheck {
  exit: boolean;
  reason?: ExitReason;
  value: number;
  pnlPerUnit: number;
  /** Progress toward max profit, e.g. 0.7 = 70% of max profit captured. */
  pctOfMaxProfit: number;
}

export function checkExit(
  pos: Pick<SpreadPosition, 'netDebit' | 'maxProfit' | 'tpValue' | 'slValue' | 'expiry'>,
  value: number,
  nowMs: number,
  expiryExitMinutes: number,
): ExitCheck {
  const pnlPerUnit = value - pos.netDebit;
  const base = { value, pnlPerUnit, pctOfMaxProfit: pnlPerUnit / pos.maxProfit };

  if (value >= pos.tpValue) return { ...base, exit: true, reason: 'TAKE_PROFIT' };
  if (pos.slValue !== null && value <= pos.slValue) return { ...base, exit: true, reason: 'STOP_LOSS' };
  if (nowMs >= new Date(pos.expiry).getTime() - expiryExitMinutes * 60_000) {
    return { ...base, exit: true, reason: 'EXPIRY' };
  }
  return { ...base, exit: false };
}
