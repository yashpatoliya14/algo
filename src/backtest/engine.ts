import { ema } from '../indicators/ema.js';
import { riskLevels } from '../strategy/exitRules.js';
import { buildSpread, spreadTypeFor } from '../strategy/spreadBuilder.js';
import type { Candle, ExitReason, OptionQuote, Signal, SpreadType } from '../types.js';
import { bsPrice } from './blackScholes.js';

const YEAR_MS = 365 * 24 * 3_600_000;

export interface BacktestParams {
  emaFast: number;
  emaSlow: number;
  tfMs: number;
  minRR: number;
  tpPct: number;
  slPct: number;
  maxStrikeSteps: number;
  strikeStep: number;
  dteDays: number;
  iv: number;
  riskFree: number;
  halfSpreadPct: number;
  expiryExitMinutes: number;
  contractValue: number;
  contracts: number;
}

export interface BtTrade {
  type: SpreadType;
  entryTime: number;
  exitTime: number;
  entrySpot: number;
  exitSpot: number;
  longStrike: number;
  shortStrike: number;
  debit: number;
  exitValue: number;
  rr: number;
  reason: ExitReason;
  pnlUsd: number;
}

export interface BacktestResult {
  trades: BtTrade[];
  signals: number;
  skipped: number;
  stats: {
    trades: number;
    wins: number;
    winRate: number;
    totalPnlUsd: number;
    avgPnlUsd: number;
    maxDrawdownUsd: number;
    byReason: Record<string, number>;
  };
}

interface OpenPos {
  type: SpreadType;
  long: { type: 'CALL' | 'PUT'; strike: number };
  short: { type: 'CALL' | 'PUT'; strike: number };
  expiryMs: number;
  debit: number;
  maxProfit: number;
  tpValue: number;
  slValue: number | null;
  rr: number;
  entryTime: number;
  entrySpot: number;
}

/**
 * Replays candles through the same signal / strike-selection / exit logic used live.
 * Option prices come from Black-Scholes with a constant IV (real historical option quotes are not
 * available from Delta's public API), so treat results as an approximation of the strategy's behaviour.
 *
 * TP/SL are checked intrabar against the candle high/low (approximates the live 20s polling);
 * reversals and expiry exits use the candle close.
 */
export function runBacktest(candles: Candle[], p: BacktestParams): BacktestResult {
  const closes = candles.map((c) => c.close);
  const fast = ema(closes, p.emaFast);
  const slow = ema(closes, p.emaSlow);
  const trades: BtTrade[] = [];
  let pos: OpenPos | null = null;
  let signals = 0;
  let skipped = 0;

  const h = p.halfSpreadPct;
  const midValue = (o: OpenPos, S: number, t: number) => {
    const T = Math.max(o.expiryMs - t, 0) / YEAR_MS;
    const l = bsPrice(o.long.type, S, o.long.strike, T, p.riskFree, p.iv);
    const s = bsPrice(o.short.type, S, o.short.strike, T, p.riskFree, p.iv);
    return { value: l - s, cost: h * (l + s) }; // cost = bid/ask paid when closing both legs
  };

  const close = (o: OpenPos, exitTime: number, exitSpot: number, exitValue: number, reason: ExitReason) => {
    trades.push({
      type: o.type,
      entryTime: o.entryTime,
      exitTime,
      entrySpot: o.entrySpot,
      exitSpot,
      longStrike: o.long.strike,
      shortStrike: o.short.strike,
      debit: o.debit,
      exitValue,
      rr: o.rr,
      reason,
      pnlUsd: (exitValue - o.debit) * p.contractValue * p.contracts,
    });
  };

  const open = (signal: Signal, S: number, t: number): OpenPos | null => {
    const expiryMs = t + p.dteDays * 86_400_000;
    const T = (expiryMs - t) / YEAR_MS;
    const atm = Math.round(S / p.strikeStep) * p.strikeStep;
    const chain: OptionQuote[] = [];
    for (let k = -p.maxStrikeSteps - 1; k <= p.maxStrikeSteps + 1; k++) {
      const strike = atm + k * p.strikeStep;
      if (strike <= 0) continue;
      for (const type of ['CALL', 'PUT'] as const) {
        const mid = bsPrice(type, S, strike, T, p.riskFree, p.iv);
        chain.push({
          symbol: `${type}-${strike}`,
          productId: 0,
          type,
          strike,
          expiry: new Date(expiryMs),
          bid: mid * (1 - h),
          ask: mid * (1 + h),
          mark: mid,
          oi: 0,
        });
      }
    }
    const built = buildSpread(signal, chain, S, {
      minRR: p.minRR,
      maxStrikeSteps: p.maxStrikeSteps,
      maxBidAskPct: Number.POSITIVE_INFINITY,
      minOi: 0,
    });
    if (!built.ok) return null;
    const c = built.candidate;
    const lv = riskLevels(c.debit, c.width, p.tpPct, p.slPct);
    return {
      type: spreadTypeFor(signal),
      long: { type: c.long.type, strike: c.long.strike },
      short: { type: c.short.type, strike: c.short.strike },
      expiryMs,
      debit: c.debit,
      maxProfit: lv.maxProfit,
      tpValue: lv.tpValue,
      slValue: lv.slValue,
      rr: lv.rr,
      entryTime: t,
      entrySpot: S,
    };
  };

  for (let i = 1; i < candles.length; i++) {
    const bar = candles[i]!;
    const t = bar.time * 1000 + p.tfMs; // decisions happen at candle close

    // 1. Exits for an already-open position (TP/SL intrabar, then expiry at close).
    if (pos && pos.entryTime < t) {
      const bull = pos.type === 'BULL_CALL';
      const fav = midValue(pos, bull ? bar.high : bar.low, t);
      const adv = midValue(pos, bull ? bar.low : bar.high, t);
      const atClose = midValue(pos, bar.close, t);
      if (fav.value >= pos.tpValue) {
        close(pos, t, bull ? bar.high : bar.low, pos.tpValue - fav.cost, 'TAKE_PROFIT');
        pos = null;
      } else if (pos.slValue !== null && adv.value <= pos.slValue) {
        close(pos, t, bull ? bar.low : bar.high, pos.slValue - adv.cost, 'STOP_LOSS');
        pos = null;
      } else if (t >= pos.expiryMs - p.expiryExitMinutes * 60_000) {
        close(pos, t, bar.close, atClose.value - atClose.cost, 'EXPIRY');
        pos = null;
      }
    }

    // 2. Crossover on this candle.
    const fp = fast[i - 1]!, sp = slow[i - 1]!, fn = fast[i]!, sn = slow[i]!;
    if ([fp, sp, fn, sn].some(Number.isNaN)) continue;
    let signal: Signal | null = null;
    if (fp <= sp && fn > sn) signal = 'BUY';
    else if (fp >= sp && fn < sn) signal = 'SELL';
    if (!signal) continue;
    signals++;

    if (pos && pos.type !== spreadTypeFor(signal)) {
      const v = midValue(pos, bar.close, t);
      close(pos, t, bar.close, v.value - v.cost, 'REVERSAL');
      pos = null;
    }
    if (!pos) {
      pos = open(signal, bar.close, t);
      if (!pos) skipped++;
    }
  }

  // Close anything still open at the last candle so stats are complete.
  if (pos) {
    const last = candles[candles.length - 1]!;
    const t = last.time * 1000 + p.tfMs;
    const v = midValue(pos, last.close, t);
    close(pos, t, last.close, v.value - v.cost, 'MANUAL');
  }

  let equity = 0, peak = 0, maxDd = 0, wins = 0;
  const byReason: Record<string, number> = {};
  for (const tr of trades) {
    equity += tr.pnlUsd;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
    if (tr.pnlUsd > 0) wins++;
    byReason[tr.reason] = (byReason[tr.reason] ?? 0) + 1;
  }
  return {
    trades,
    signals,
    skipped,
    stats: {
      trades: trades.length,
      wins,
      winRate: trades.length ? wins / trades.length : 0,
      totalPnlUsd: equity,
      avgPnlUsd: trades.length ? equity / trades.length : 0,
      maxDrawdownUsd: maxDd,
      byReason,
    },
  };
}
