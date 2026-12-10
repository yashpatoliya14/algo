import { ema } from '../indicators/ema.js';
import { atr, supertrend, type Trend } from '../indicators/supertrend.js';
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

  // ── Optional rules ("my version"); each is off when left out ──
  /** Option harvest: when the short option's mid falls to (1 − x) of its sale price, buy it back and sell a
   *  fresh one (next expiry with minMinutesToExpiry left). The future stays. 0 = off. */
  optionTpPct?: number;
  /** Entry only if the close is beyond the slow EMA by ≥ x × ATR(14) of the entry timeframe. 0 = off. */
  crossAtrMin?: number;
  /** Entry only if IV ≥ x × realized volatility of the last day of entry candles (IV is the constant `iv`). 0 = off. */
  ivRvMin?: number;
  /** After a stop, ignore entry signals for this long (ms). 0 = off. */
  cooldownMs?: number;
  /** No new entries for the rest of the UTC day after this many stops that day. 0 = off. */
  maxStopsPerDay?: number;
  /** Close when the trend-timeframe Supertrend turns against the position. */
  exitOnTrendFlip?: boolean;
  /** Stop beyond the break-even by x × ATR of the trend timeframe (the Supertrend's ATR). 0 = exactly at break-even. */
  stopBufferAtr?: number;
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

/**
 * For each entry candle, the last trend candle CLOSED at or before its close: its Supertrend direction and its
 * ATR (the Supertrend's ATR period).
 */
export function trendInfoAtEntry(
  entry: Candle[],
  trendCandles: Candle[],
  p: StBacktestParams,
): { trend: (Trend | null)[]; atr: number[] } {
  const st = supertrend(trendCandles, p.atrPeriod, p.factor);
  const a = atr(trendCandles, p.atrPeriod);
  const trend: (Trend | null)[] = [];
  const atrs: number[] = [];
  let j = -1;
  for (const bar of entry) {
    const closeMs = bar.time * 1000 + p.entryTfMs;
    while (j + 1 < trendCandles.length && trendCandles[j + 1]!.time * 1000 + p.trendTfMs <= closeMs) j++;
    trend.push(j >= 0 ? (st.trend[j] ?? null) : null);
    atrs.push(j >= 0 ? (a[j] ?? NaN) : NaN);
  }
  return { trend, atr: atrs };
}

/** For each entry candle, the Supertrend direction of the last trend candle CLOSED at or before its close. */
export function trendAtEntry(entry: Candle[], trendCandles: Candle[], p: StBacktestParams): (Trend | null)[] {
  return trendInfoAtEntry(entry, trendCandles, p).trend;
}

/** Annualised volatility of the `n` close-to-close log returns ending at index `i`. NaN when there is too little history. */
export function rollingVol(closes: number[], i: number, n: number, tfMs: number): number {
  if (i < n) return NaN;
  let sum = 0, sq = 0;
  for (let k = i - n + 1; k <= i; k++) {
    const r = Math.log(closes[k]! / closes[k - 1]!);
    sum += r;
    sq += r * r;
  }
  const mean = sum / n;
  const variance = (sq - n * mean * mean) / (n - 1);
  return Math.sqrt(Math.max(variance, 0) * (YEAR_MS / tfMs));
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
  const { trend, atr: trendAtr } = trendInfoAtEntry(entry, trendCandles, p);
  const entryAtr = atr(entry, 14);
  const closes = entry.map((c) => c.close);
  const volBars = Math.max(2, Math.round(DAY_MS / p.entryTfMs)); // one day of entry candles
  const optTp = p.optionTpPct ?? 0;
  const stopBuf = p.stopBufferAtr ?? 0;
  let cooldownUntil = 0;
  const stopsByDay = new Map<number, number>();
  /** Bookkeeping for the daily stop limit and the cooldown. */
  const onClosed = (reason: ExitReason, t: number) => {
    if (reason !== 'STOP_LOSS') return;
    cooldownUntil = t + (p.cooldownMs ?? 0);
    const day = Math.floor(t / DAY_MS);
    stopsByDay.set(day, (stopsByDay.get(day) ?? 0) + 1);
  };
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
  /** Break-even on the losing side (fees left out, as in the live bot), pushed out by stopBuf × trend ATR at bar i. */
  const stopOf = (ps: Pos, s: number, i: number) => {
    if (!p.useBreakEvenStop) return null;
    const be = breakEvenStop(legs(ps), ps.realized, ps.direction, s);
    if (be === null || !stopBuf) return be;
    const a = trendAtr[i]!;
    if (Number.isNaN(a)) return be;
    return ps.direction === 'LONG' ? be - stopBuf * a : be + stopBuf * a;
  };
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
    onClosed(reason, t);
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

  const open = (direction: CoveredDirection, s: number, t: number, i: number): Pos => {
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
    ps.stop = stopOf(ps, s, i);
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
        pos.stop = stopOf(pos, bar.close, i);
        if (p.useBreakEvenStop && (pos.stop === null || (long ? bar.close <= pos.stop : bar.close >= pos.stop))) {
          close(pos, bar.close, t, 'STOP_LOSS');
          pos = null;
        }
      }
    }

    // 4. Option harvest: the short option lost optTp of its value → buy it back, sell a fresh one (future stays).
    if (pos?.option && optTp > 0 && optMid(pos.option, bar.close, t) <= (1 - optTp) * pos.option.premium) {
      buyBack(pos, bar.close, t);
      sellOption(pos, bar.close, t);
      pos.rolls++;
      pos.stop = stopOf(pos, bar.close, i);
    }

    // 5. Trend exit: the trend-timeframe Supertrend now points against the position.
    const tr = trend[i] ?? null;
    if (pos && p.exitOnTrendFlip && tr && tr !== (pos.direction === 'LONG' ? 'UP' : 'DOWN')) {
      close(pos, bar.close, t, 'TREND_FLIP');
      pos = null;
    }

    // 6. Entry signal on this candle's close: EMA cross in the direction of the Supertrend.
    const f0 = fast[i - 1]!, s0 = slow[i - 1]!, f1 = fast[i]!, s1 = slow[i]!;
    if ([f0, s0, f1, s1].some(Number.isNaN)) continue;
    const cross: Trend | null = f0 <= s0 && f1 > s1 ? 'UP' : f0 >= s0 && f1 < s1 ? 'DOWN' : null;
    const signal = entrySignal(cross, tr);
    if (!signal) continue;
    signals++;
    const direction: CoveredDirection = signal === 'BUY' ? 'LONG' : 'SHORT';
    if (pos?.direction === direction) continue;
    // Entry filters (optional rules). They also block a reversal: the open position is then kept.
    const sign = direction === 'LONG' ? 1 : -1;
    if (p.crossAtrMin && !(sign * (bar.close - s1) >= p.crossAtrMin * entryAtr[i]!)) continue;
    if (p.ivRvMin && !(p.iv >= p.ivRvMin * rollingVol(closes, i, volBars, p.entryTfMs))) continue;
    if (p.cooldownMs && t < cooldownUntil) continue;
    if (p.maxStopsPerDay && (stopsByDay.get(Math.floor(t / DAY_MS)) ?? 0) >= p.maxStopsPerDay) continue;
    if (pos) {
      close(pos, bar.close, t, 'REVERSAL');
      pos = null;
    }
    pos = open(direction, bar.close, t, i);
  }

  if (pos) {
    const last = entry.at(-1)!;
    close(pos, last.close, last.time * 1000 + p.entryTfMs, 'MANUAL');
  }

  return { trades, signals, stats: tradeStats(trades) };
}

/** Win rate, P&L, profit factor, drawdown… of a list of trades (in order). */
export function tradeStats(
  trades: { entryTime: number; exitTime: number; pnlUsd: number; reason: string }[],
): StBacktestResult['stats'] {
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
