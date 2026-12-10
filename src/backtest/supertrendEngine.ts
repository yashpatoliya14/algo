import { supertrend } from '../indicators/supertrend.js';
import { breakEvenStop, type PayoffLeg } from '../strategy/payoff.js';
import type { Candle, CoveredDirection, ExitReason } from '../types.js';
import { bsPrice } from './blackScholes.js';

const YEAR_MS = 365 * 24 * 3_600_000;
const DAY_MS = 86_400_000;

export interface StBacktestParams {
  atrPeriod: number;
  factor: number;
  tfMs: number;
  /** false = future only (no option, so no premium): a baseline to compare against. */
  useOption: boolean;
  /** false = no break-even stop: only Supertrend flips close trades. */
  useBreakEvenStop: boolean;
  /** Stop this many points beyond the break-even (live: ST_STOP_BUFFER_POINTS). */
  stopBufferPoints: number;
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
  flips: number;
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
 * Replays candles through the live rules: Supertrend flip → future + short nearest-expiry option,
 * stop at the break-even of the expiry payoff, roll before expiry, close everything on the opposite flip.
 *
 * Option prices are Black-Scholes at a constant IV (Delta's public API has no historical option quotes),
 * so the result depends heavily on the IV you choose. The stop is checked intrabar on the candle
 * high/low; a gap through the stop fills at the candle open.
 */
export function runSupertrendBacktest(candles: Candle[], p: StBacktestParams): StBacktestResult {
  const st = supertrend(candles, p.atrPeriod, p.factor);
  const trades: StTrade[] = [];
  let pos: Pos | null = null;
  let flips = 0;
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
    p.useBreakEvenStop ? breakEvenStop(legs(ps), ps.realized, ps.direction, s, p.stopBufferPoints) : null;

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

  for (let i = 1; i < candles.length; i++) {
    const bar = candles[i]!;
    const tOpen = bar.time * 1000;
    const t = tOpen + p.tfMs; // decisions at candle close

    if (pos) {
      // 1. Break-even stop, intrabar. Option valued at the bar open time (more time value = conservative).
      if (p.useBreakEvenStop) {
        const long = pos.direction === 'LONG';
        const hit = pos.stop === null || (long ? bar.low <= pos.stop : bar.high >= pos.stop);
        if (hit) {
          const px = pos.stop === null ? bar.open : long ? Math.min(bar.open, pos.stop) : Math.max(bar.open, pos.stop);
          close(pos, px, tOpen, 'STOP_LOSS');
          pos = null;
        }
      }
      // 2. Roll the option before it expires.
      if (pos?.option && t >= pos.option.expiryMs - p.rollMinutes * 60_000) {
        const at = Math.min(t, pos.option.expiryMs);
        buyBack(pos, bar.close, at);
        if (p.roll) {
          sellOption(pos, bar.close, t);
          pos.rolls++;
        }
        pos.stop = stopOf(pos, bar.close);
        const long = pos.direction === 'LONG';
        if (p.useBreakEvenStop && (pos.stop === null || (long ? bar.close <= pos.stop : bar.close >= pos.stop))) {
          close(pos, bar.close, t, 'STOP_LOSS');
          pos = null;
        }
      }
    }

    // 3. Supertrend flip on this candle's close.
    const prev = st.trend[i - 1], now = st.trend[i];
    if (!prev || !now || prev === now) continue;
    flips++;
    const direction: CoveredDirection = now === 'UP' ? 'LONG' : 'SHORT';
    if (pos && pos.direction !== direction) {
      close(pos, bar.close, t, 'REVERSAL');
      pos = null;
    }
    if (!pos) pos = open(direction, bar.close, t);
  }

  if (pos) {
    const last = candles.at(-1)!;
    close(pos, last.close, last.time * 1000 + p.tfMs, 'MANUAL');
  }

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
    trades,
    flips,
    stats: {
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
    },
  };
}
