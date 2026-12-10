/**
 * "Directional option selling" (the setup from the video), options only:
 *   1h Supertrend DOWN → sell an ATM monthly CALL; UP → sell an ATM monthly PUT.
 *   Exit: take-profit when the option has lost `tpPct` of its value (0.7 = keep 70% of the premium),
 *         stop-loss when it is worth `slMult` × the premium (2 = lose 1× the premium),
 *         the Supertrend flips (close, then sell the other side),
 *         or `rollDays` days are left to expiry (close, sell next month's).
 *   After a take-profit or a roll a fresh ATM option is sold at once if the trend still holds; after a
 *   stop-loss the strategy waits for the next Supertrend flip.
 *
 * There is no historical option data, so options are priced with Black-Scholes at IV = realized
 * volatility of the last `volDays` days × `ivMult` (min `ivFloor`). The result moves with that choice.
 */
import { supertrend, type Trend } from '../indicators/supertrend.js';
import type { Candle, OptionType } from '../types.js';
import { bsPrice } from './blackScholes.js';
import { rollingVol } from './supertrendEngine.js';

const YEAR_MS = 365 * 86_400_000;
const DAY_MS = 86_400_000;

export interface OsParams {
  atrPeriod: number;
  factor: number;
  /** Candle timeframe (the Supertrend runs on these candles), e.g. 1h. */
  tfMs: number;
  /** Buy back when the option has lost this share of its sale price (0.7 → at 30% of the premium). */
  tpPct: number;
  /** Buy back when the option is worth this many times its sale price. */
  slMult: number;
  /** Close and roll to next month's expiry with this many days left. A new option has more than this left. */
  rollDays: number;
  expiryHourUtc: number;
  strikeStep: number;
  volDays: number;
  ivMult: number;
  ivFloor: number;
  halfSpreadPct: number;
  /** Option fee per side, share of the underlying notional (capped at `feeCapPct` of the premium). */
  optFeePct: number;
  feeCapPct: number;
  /** BTC per trade. */
  qty: number;
}

export type OsExit = 'TAKE_PROFIT' | 'STOP_LOSS' | 'TREND_FLIP' | 'ROLL' | 'END';

export interface OsTrade {
  type: OptionType;
  strike: number;
  expiryMs: number;
  entryTime: number;
  exitTime: number;
  entrySpot: number;
  exitSpot: number;
  premium: number;
  exitPrice: number;
  iv: number;
  feesUsd: number;
  reason: OsExit;
  pnlUsd: number;
}

/** Last Friday of month `m` (0-based, may overflow into the next year) at `hourUtc`. */
export function monthlyExpiry(y: number, m: number, hourUtc: number): number {
  const lastDay = new Date(Date.UTC(y, m + 1, 0, hourUtc));
  const back = (lastDay.getUTCDay() - 5 + 7) % 7;
  return lastDay.getTime() - back * DAY_MS;
}

/** First monthly expiry more than `minDays` days after t. */
export function pickMonthlyExpiry(t: number, hourUtc: number, minDays: number): number {
  const d = new Date(t);
  for (let k = 0; ; k++) {
    const e = monthlyExpiry(d.getUTCFullYear(), d.getUTCMonth() + k, hourUtc);
    if (e - t > minDays * DAY_MS) return e;
  }
}

export function runOptionSellBacktest(candles: Candle[], p: OsParams): OsTrade[] {
  const st = supertrend(candles, p.atrPeriod, p.factor);
  const closes = candles.map((c) => c.close);
  const volBars = Math.round((p.volDays * DAY_MS) / p.tfMs);
  const ivAt = (i: number) => {
    const rv = rollingVol(closes, i, volBars, p.tfMs);
    return Number.isNaN(rv) ? NaN : Math.max(p.ivFloor, rv * p.ivMult);
  };
  const h = p.halfSpreadPct;
  const fee = (spot: number, optPrice: number) => Math.min(p.optFeePct * spot, p.feeCapPct * optPrice) * p.qty;

  const trades: OsTrade[] = [];
  let pos: { type: OptionType; strike: number; expiryMs: number; entryTime: number; entrySpot: number; premium: number; iv: number; fees: number } | null = null;
  /** After a stop-loss: no new trade until the trend differs from this. */
  let blocked: Trend | null = null;

  const value = (s: number, t: number, iv: number) =>
    bsPrice(pos!.type, s, pos!.strike, Math.max(pos!.expiryMs - t, 0) / YEAR_MS, 0, iv);
  const close = (spot: number, t: number, mid: number, reason: OsExit, fillAt?: number) => {
    const ask = (fillAt ?? mid) * (1 + h);
    const fees = pos!.fees + fee(spot, ask);
    trades.push({
      type: pos!.type,
      strike: pos!.strike,
      expiryMs: pos!.expiryMs,
      entryTime: pos!.entryTime,
      exitTime: t,
      entrySpot: pos!.entrySpot,
      exitSpot: spot,
      premium: pos!.premium,
      exitPrice: ask,
      iv: pos!.iv,
      feesUsd: fees,
      reason,
      pnlUsd: (pos!.premium - ask) * p.qty - fees,
    });
    if (reason === 'STOP_LOSS') blocked = pos!.type === 'CALL' ? 'DOWN' : 'UP';
    pos = null;
  };

  for (let i = 1; i < candles.length; i++) {
    const bar = candles[i]!;
    const tOpen = bar.time * 1000;
    const t = tOpen + p.tfMs;
    const ivPrev = ivAt(i - 1);
    const ivNow = ivAt(i);
    const trend = st.trend[i] ?? null;

    if (pos && !Number.isNaN(ivPrev)) {
      const sl = p.slMult * pos.premium;
      const tp = (1 - p.tpPct) * pos.premium;
      const call = pos.type === 'CALL';
      const worst = call ? bar.high : bar.low;
      const best = call ? bar.low : bar.high;
      // Intrabar on the high/low, valued at the bar open (more time value: conservative); stop first.
      const vOpen = value(bar.open, tOpen, ivPrev);
      if (vOpen >= sl) close(bar.open, tOpen, vOpen, 'STOP_LOSS');
      else if (value(worst, tOpen, ivPrev) >= sl) close(worst, tOpen, sl, 'STOP_LOSS');
      else if (vOpen <= tp) close(bar.open, tOpen, vOpen, 'TAKE_PROFIT');
      else if (value(best, tOpen, ivPrev) <= tp) close(best, tOpen, tp, 'TAKE_PROFIT');
    }
    if (pos && !Number.isNaN(ivNow)) {
      // At the close: time decay and today's IV.
      const v = value(bar.close, t, ivNow);
      const wrongSide = trend !== null && trend !== (pos.type === 'CALL' ? 'DOWN' : 'UP');
      if (v >= p.slMult * pos.premium) close(bar.close, t, v, 'STOP_LOSS');
      else if (v <= (1 - p.tpPct) * pos.premium) close(bar.close, t, v, 'TAKE_PROFIT');
      else if (wrongSide) close(bar.close, t, v, 'TREND_FLIP');
      else if (pos.expiryMs - t <= p.rollDays * DAY_MS) close(bar.close, t, v, 'ROLL');
    }

    if (blocked !== null && trend !== blocked) blocked = null;
    if (pos || trend === null || trend === blocked || Number.isNaN(ivNow)) continue;
    const type: OptionType = trend === 'DOWN' ? 'CALL' : 'PUT';
    const strike = Math.round(bar.close / p.strikeStep) * p.strikeStep;
    const expiryMs = pickMonthlyExpiry(t, p.expiryHourUtc, p.rollDays);
    const mid = bsPrice(type, bar.close, strike, (expiryMs - t) / YEAR_MS, 0, ivNow);
    const premium = mid * (1 - h);
    pos = { type, strike, expiryMs, entryTime: t, entrySpot: bar.close, premium, iv: ivNow, fees: fee(bar.close, premium) };
  }

  if (pos) {
    const last = candles.at(-1)!;
    const t = last.time * 1000 + p.tfMs;
    close(last.close, t, value(last.close, t, ivAt(candles.length - 1)), 'END');
  }
  return trades;
}
