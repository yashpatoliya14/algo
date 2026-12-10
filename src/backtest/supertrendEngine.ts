import { ema } from '../indicators/ema.js';
import { supertrend, type Trend } from '../indicators/supertrend.js';
import { breakEvenStop, maxProfit, payoffAt, type PayoffLeg } from '../strategy/payoff.js';
import { entrySignal } from '../strategy/supertrendSignal.js';
import type { Candle, CoveredDirection, ExitReason } from '../types.js';
import { bsPrice } from './blackScholes.js';

const YEAR_MS = 365 * 24 * 3_600_000;
const DAY_MS = 86_400_000;

export interface StBacktestParams {
  atrPeriod: number;
  factor: number;
  /** Supertrend (trend) timeframe, e.g. 1h. */
  trendTfMs: number;
  /** EMA crossover (entry) timeframe, e.g. 15m: the loop steps through these candles. */
  entryTfMs: number;
  emaFast: number;
  emaSlow: number;
  /** Close when open P&L ≥ this share of the max profit at expiry; 0 = off. */
  takeProfitPct: number;
  /** false = future only (no option, so no premium and no take-profit): a baseline to compare against. */
  useOption: boolean;
  /** false = no break-even stop: only signals (and the take-profit) close trades. */
  useBreakEvenStop: boolean;
  /** Sell the next expiry's option when one expires (live: ST_ROLL). */
  roll: boolean;
  strikeStep: number;
  strikeSteps: number;
  iv: number;
  halfSpreadPct: number;
  futFeePct: number;
  optFeePct: number;
  minMinutesToExpiry: number;
  rollMinutes: number;
  /** Daily option expiry, hour in UTC (Delta India: 12). */
  expiryHourUtc: number;
  /** Units of underlying traded (contracts × contract value). */
  qty: number;
}

export interface StTrade {
  direction: CoveredDirection;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  stopAtEntry: number | null;
  rolls: number;
  premiumUsd: number;
  feesUsd: number;
  reason: ExitReason;
  pnlUsd: number;
}

export interface StBacktestResult {
  trades: StTrade[];
  /** Entry signals seen (EMA cross in the Supertrend's direction), also those while already in that direction. */
  signals: number;
  stats: {
    trades: number;
    wins: number;
    winRate: number;
    totalPnlUsd: number;
    avgPnlUsd: number;
    avgWinUsd: number;
    avgLossUsd: number;
    profitFactor: number;
    maxDrawdownUsd: number;
    byReason: Record<string, number>;
    avgHoldHours: number;
  };
}

interface Opt {
  type: 'CALL' | 'PUT';
  strike: number;
  expiryMs: number;
  premium: number;
}

interface Pos {
  direction: CoveredDirection;
  entryTime: number;
  entryPrice: number;
  option: Opt | null;
  realized: number;
  premiumUsd: number;
  feesUsd: number;
  rolls: number;
  stop: number | null;
  stopAtEntry: number | null;
}

/** Next daily expiry at `hourUtc` that is at least `minMs` after `t`. */
export function nextExpiry(t: number, hourUtc: number, minMs: number): number {
  const d = new Date(t + minMs);
  let e = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hourUtc);
  if (e < t + minMs) e += DAY_MS;
  return e;
}

/** For each entry candle, the Supertrend direction of the last trend candle CLOSED at or before its close. */
export function trendAtEntry(entry: Candle[], trendCandles: Candle[], p: StBacktestParams): (Trend | null)[] {
  const st = supertrend(trendCandles, p.atrPeriod, p.factor);
  const out: (Trend | null)[] = [];
  let j = -1;
  for (const bar of entry) {
    const closeMs = bar.time * 1000 + p.entryTfMs;
    while (j + 1 < trendCandles.length && trendCandles[j + 1]!.time * 1000 + p.trendTfMs <= closeMs) j++;
    out.push(j >= 0 ? (st.trend[j] ?? null) : null);
  }
  return out;
}

/**
 * Replays candles through the live rules: on each closed entry candle (15m), an EMA fast/slow crossover in the
 * direction of the trend-timeframe (1h) Supertrend → future + short nearest-expiry option. Exits: stop at the
 * break-even of the expiry payoff, take-profit at `takeProfitPct` of the max profit, or the opposite signal
 * (reverse). The option is rolled before expiry.
 *
 * Option prices are Black-Scholes at a constant IV (Delta's public API has no historical option quotes),
 * so the result depends heavily on the IV you choose. The stop and the take-profit are checked intrabar on
 * the candle high/low (stop first, the conservative order); a gap through either fills at the candle open.
 */
export function runSupertrendBacktest(entry: Candle[], trendCandles: Candle[], p: StBacktestParams): StBacktestResult {
  const trend = trendAtEntry(entry, trendCandles, p);
  const closes = entry.map((c) => c.close);
  const fast = ema(closes, p.emaFast);
  const slow = ema(closes, p.emaSlow);
  const trades: StTrade[] = [];
  let pos: Pos | null = null;
  let signals = 0;
  const h = p.halfSpreadPct;
  const q = p.qty;

  const optMid = (o: Opt, s: number, t: number) =>
    bsPrice(o.type, s, o.strike, Math.max(o.expiryMs - t, 0) / YEAR_MS, 0, p.iv);
  const optFee = (s: number) => p.optFeePct * s * q;
  const futFee = (s: number) => p.futFeePct * s * q;

  const legs = (ps: Pos): PayoffLeg[] => {
    const out: PayoffLeg[] = [
      { kind: 'FUTURE', side: ps.direction === 'LONG' ? 'BUY' : 'SELL', price: ps.entryPrice, qty: q },
    ];
    if (ps.option) out.push({ kind: ps.option.type, side: 'SELL', price: ps.option.premium, strike: ps.option.strike, qty: q });
    return out;
  };
  const stopOf = (ps: Pos, s: number) =>
    // Fees are left out of the break-even, as in the live bot (it does not know them).
    p.useBreakEvenStop ? breakEvenStop(legs(ps), ps.realized, ps.direction, s) : null;
  /** Take-profit in USD, as in the live bot: share of the max expiry payoff; null = none (no option). */
  const targetOf = (ps: Pos) => {
    if (p.takeProfitPct <= 0 || !ps.option) return null;
    const max = maxProfit(legs(ps), ps.realized);
    return max !== null && max > 0 ? p.takeProfitPct * max : null;
  };
  /** Open P&L like the live bot: future at `s` + option at its mid + booked P&L (fees left out). */
  const openPnl = (ps: Pos, s: number, t: number) => {
    const fut = payoffAt(legs({ ...ps, option: null }), s, ps.realized);
    return ps.option ? fut + (ps.option.premium - optMid(ps.option, s, t)) * q : fut;
  };

  const sellOption = (ps: Pos, s: number, t: number) => {
    const type = ps.direction === 'LONG' ? 'CALL' : 'PUT';
    const atm = Math.round(s / p.strikeStep) * p.strikeStep;
    const strike = atm + (type === 'CALL' ? 1 : -1) * p.strikeSteps * p.strikeStep;
    const expiryMs = nextExpiry(t, p.expiryHourUtc, p.minMinutesToExpiry * 60_000);
    const premium = bsPrice(type, s, strike, (expiryMs - t) / YEAR_MS, 0, p.iv) * (1 - h);
    ps.option = { type, strike, expiryMs, premium };
    ps.premiumUsd += premium * q;
    ps.feesUsd += optFee(s);
  };

  /** Buy back the option at the ask; its P&L is booked. */
  const buyBack = (ps: Pos, s: number, t: number) => {
    if (!ps.option) return;
    const ask = optMid(ps.option, s, t) * (1 + h);
    ps.realized += (ps.option.premium - ask) * q;
    ps.feesUsd += optFee(s);
    ps.option = null;
  };

  const close = (ps: Pos, s: number, t: number, reason: ExitReason) => {
    buyBack(ps, s, t);
    ps.feesUsd += futFee(s);
    const fut = (ps.direction === 'LONG' ? s - ps.entryPrice : ps.entryPrice - s) * q;
    trades.push({
      direction: ps.direction,
      entryTime: ps.entryTime,
      exitTime: t,
      entryPrice: ps.entryPrice,
      exitPrice: s,
      stopAtEntry: ps.stopAtEntry,
      rolls: ps.rolls,
      premiumUsd: ps.premiumUsd,
      feesUsd: ps.feesUsd,
      reason,
      pnlUsd: fut + ps.realized - ps.feesUsd,
    });
  };

  const open = (direction: CoveredDirection, s: number, t: number): Pos => {
    const ps: Pos = {
      direction,
      entryTime: t,
      entryPrice: s,
      option: null,
      realized: 0,
      premiumUsd: 0,
      feesUsd: futFee(s),
      rolls: 0,
      stop: null,
      stopAtEntry: null,
    };
    if (p.useOption) sellOption(ps, s, t);
    ps.stop = stopOf(ps, s);
    ps.stopAtEntry = ps.stop;
    return ps;
  };

  for (let i = 1; i < entry.length; i++) {
    const bar = entry[i]!;
    const tOpen = bar.time * 1000;
    const t = tOpen + p.entryTfMs; // decisions at candle close

    if (pos) {
      const long = pos.direction === 'LONG';
      // 1. Break-even stop, intrabar. Option valued at the bar open time (more time value = conservative).
      if (p.useBreakEvenStop) {
        const hit = pos.stop === null || (long ? bar.low <= pos.stop : bar.high >= pos.stop);
        if (hit) {
          const px = pos.stop === null ? bar.open : long ? Math.min(bar.open, pos.stop) : Math.max(bar.open, pos.stop);
          close(pos, px, tOpen, 'STOP_LOSS');
          pos = null;
        }
      }
      // 2. Take-profit, intrabar: the first price between the open and the bar's best price where the
      //    open P&L reaches the target (found by bisection; the P&L rises monotonically that way).
      const target = pos ? targetOf(pos) : null;
      if (pos && target !== null) {
        const best = long ? bar.high : bar.low;
        const pnl = (s: number) => openPnl(pos!, s, tOpen);
        if (pnl(bar.open) >= target) {
          close(pos, bar.open, tOpen, 'TAKE_PROFIT');
          pos = null;
        } else if (pnl(best) >= target) {
          let lo = bar.open, hi = best;
          for (let k = 0; k < 40; k++) {
            const mid = (lo + hi) / 2;
            if (pnl(mid) >= target) hi = mid;
            else lo = mid;
          }
          close(pos, hi, tOpen, 'TAKE_PROFIT');
          pos = null;
        }
      }
      // 3. Roll the option before it expires.
      if (pos?.option && t >= pos.option.expiryMs - p.rollMinutes * 60_000) {
        const at = Math.min(t, pos.option.expiryMs);
        buyBack(pos, bar.close, at);
        if (p.roll) {
          sellOption(pos, bar.close, t);
          pos.rolls++;
        }
        pos.stop = stopOf(pos, bar.close);
        if (p.useBreakEvenStop && (pos.stop === null || (long ? bar.close <= pos.stop : bar.close >= pos.stop))) {
          close(pos, bar.close, t, 'STOP_LOSS');
          pos = null;
        }
      }
    }

    // 4. Entry signal on this candle's close: EMA cross in the direction of the Supertrend.
    const f0 = fast[i - 1]!, s0 = slow[i - 1]!, f1 = fast[i]!, s1 = slow[i]!;
    if ([f0, s0, f1, s1].some(Number.isNaN)) continue;
    const cross: Trend | null = f0 <= s0 && f1 > s1 ? 'UP' : f0 >= s0 && f1 < s1 ? 'DOWN' : null;
    const signal = entrySignal(cross, trend[i] ?? null);
    if (!signal) continue;
    signals++;
    const direction: CoveredDirection = signal === 'BUY' ? 'LONG' : 'SHORT';
    if (pos && pos.direction !== direction) {
      close(pos, bar.close, t, 'REVERSAL');
      pos = null;
    }
    if (!pos) pos = open(direction, bar.close, t);
  }

  if (pos) {
    const last = entry.at(-1)!;
    close(pos, last.close, last.time * 1000 + p.entryTfMs, 'MANUAL');
  }

  return { trades, signals, stats: tradeStats(trades) };
}

/** Win rate, P&L, profit factor, drawdown… of a list of trades (in order). */
export function tradeStats(trades: StTrade[]): StBacktestResult['stats'] {
  let equity = 0, peak = 0, maxDd = 0, wins = 0, grossWin = 0, grossLoss = 0, holdMs = 0;
  const byReason: Record<string, number> = {};
  for (const tr of trades) {
    equity += tr.pnlUsd;
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak - equity);
    if (tr.pnlUsd > 0) {
      wins++;
      grossWin += tr.pnlUsd;
    } else grossLoss -= tr.pnlUsd;
    holdMs += tr.exitTime - tr.entryTime;
    byReason[tr.reason] = (byReason[tr.reason] ?? 0) + 1;
  }
  const n = trades.length;
  return {
    trades: n,
    wins,
    winRate: n ? wins / n : 0,
    totalPnlUsd: equity,
    avgPnlUsd: n ? equity / n : 0,
    avgWinUsd: wins ? grossWin / wins : 0,
    avgLossUsd: n - wins ? -grossLoss / (n - wins) : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : Number.POSITIVE_INFINITY,
    maxDrawdownUsd: maxDd,
    byReason,
    avgHoldHours: n ? holdMs / n / 3_600_000 : 0,
  };
}
