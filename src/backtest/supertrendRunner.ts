/** npm run backtest:supertrend — downloads 1H candles from Delta (public) and compares variants of the strategy. */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import { createDeltaBroker } from '../broker/factory.js';
import type { Candle } from '../types.js';
import { fmtTime, timeframeMs } from '../utils/time.js';
import { runSupertrendBacktest, type StBacktestParams, type StBacktestResult } from './supertrendEngine.js';

/** Annualised volatility of close-to-close log returns. */
export function realizedVol(candles: Candle[], tfMs: number): number {
  const r: number[] = [];
  for (let i = 1; i < candles.length; i++) r.push(Math.log(candles[i]!.close / candles[i - 1]!.close));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const variance = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(variance * ((365 * 86_400_000) / tfMs));
}

async function main() {
  const tfMs = timeframeMs(config.ST_TIMEFRAME);
  const endSec = Math.floor(Date.now() / 1000);
  const startSec = endSec - Math.floor((config.BT_DAYS * 86_400_000 + config.ST_WARMUP_CANDLES * tfMs) / 1000);
  console.log(`Downloading ${config.ST_FUTURE_SYMBOL} ${config.ST_TIMEFRAME} candles for ${config.BT_DAYS} days…`);
  const broker = createDeltaBroker(config);
  const candles = (await broker.getCandles(config.ST_FUTURE_SYMBOL, config.ST_TIMEFRAME, startSec, endSec)).filter(
    (c) => c.time * 1000 + tfMs <= Date.now(),
  );
  if (candles.length < config.ST_WARMUP_CANDLES) throw new Error(`Only ${candles.length} candles returned.`);
  const rv = realizedVol(candles, tfMs);
  console.log(
    `Got ${candles.length} candles: ${fmtTime(candles[0]!.time * 1000)} → ${fmtTime(candles.at(-1)!.time * 1000)} | ` +
      `price ${candles[0]!.close} → ${candles.at(-1)!.close} | realized vol ${(rv * 100).toFixed(0)}%\n`,
  );

  const qty = config.ST_CONTRACTS * config.BT_CONTRACT_VALUE;
  const base: StBacktestParams = {
    atrPeriod: config.ST_ATR_PERIOD,
    factor: config.ST_FACTOR,
    tfMs,
    useOption: true,
    useBreakEvenStop: true,
    roll: config.ST_ROLL,
    strikeStep: config.ST_BT_STRIKE_STEP,
    strikeSteps: config.ST_STRIKE_STEPS,
    iv: config.ST_BT_IV,
    halfSpreadPct: config.ST_BT_HALF_SPREAD_PCT,
    futFeePct: config.ST_BT_FUT_FEE_PCT,
    optFeePct: config.ST_BT_OPT_FEE_PCT,
    minMinutesToExpiry: config.ST_MIN_MINUTES_TO_EXPIRY,
    rollMinutes: config.ST_ROLL_MINUTES,
    expiryHourUtc: Number(config.EXPIRY_TIME_UTC.slice(0, 2)),
    qty,
  };

  const perBtc = (v: number) => Math.round(v / qty); // USD per 1 BTC of position = "points"
  const row = (name: string, r: StBacktestResult) => ({
    variant: name,
    trades: r.stats.trades,
    'win %': (r.stats.winRate * 100).toFixed(0),
    'P&L pts': perBtc(r.stats.totalPnlUsd),
    'avg win': perBtc(r.stats.avgWinUsd),
    'avg loss': perBtc(r.stats.avgLossUsd),
    PF: Number.isFinite(r.stats.profitFactor) ? r.stats.profitFactor.toFixed(2) : '∞',
    'max DD pts': perBtc(r.stats.maxDrawdownUsd),
    'hold h': r.stats.avgHoldHours.toFixed(1),
    exits: Object.entries(r.stats.byReason).map(([k, v]) => `${k} ${v}`).join(', '),
  });

  const mine = runSupertrendBacktest(candles, base);
  const rows = [
    row(`YOUR RULES (${base.strikeSteps} OTM, IV ${base.iv})`, mine),
    row(`same, IV = realized ${rv.toFixed(2)}`, runSupertrendBacktest(candles, { ...base, iv: rv })),
    ...[0, 1, 2, 3]
      .filter((k) => k !== base.strikeSteps)
      .map((k) => row(`strike ${k} OTM`, runSupertrendBacktest(candles, { ...base, strikeSteps: k }))),
    row('no break-even SL (flip exit only)', runSupertrendBacktest(candles, { ...base, useBreakEvenStop: false })),
    row('future only, flip exit (baseline)', runSupertrendBacktest(candles, { ...base, useOption: false, useBreakEvenStop: false })),
  ];
  console.log(`P&L in points = USD per 1 BTC of position (× ${qty} BTC for your ${config.ST_CONTRACTS} contract(s)), after fees and bid/ask.`);
  console.table(rows);
  console.log(
    `Assumptions: options priced with Black-Scholes at a constant IV; strikes every ${base.strikeStep}; daily expiry ` +
      `${config.EXPIRY_TIME_UTC} UTC; ±${base.halfSpreadPct * 100}% option bid/ask; fees ${base.futFeePct * 100}% (future) and ` +
      `${base.optFeePct * 100}% of notional (option) per side.\n`,
  );

  const out = path.resolve('data/supertrend-backtest-trades.csv');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const header = 'direction,entryTime,exitTime,entryPrice,exitPrice,stopAtEntry,rolls,premiumUsd,feesUsd,reason,pnlUsd';
  const lines = mine.trades.map((t) =>
    [t.direction, new Date(t.entryTime).toISOString(), new Date(t.exitTime).toISOString(), t.entryPrice, t.exitPrice,
     t.stopAtEntry?.toFixed(1) ?? '', t.rolls, t.premiumUsd.toFixed(4), t.feesUsd.toFixed(4), t.reason, t.pnlUsd.toFixed(4)].join(','),
  );
  fs.writeFileSync(out, [header, ...lines].join('\n'));
  console.log(`Trades for YOUR RULES written to ${out}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
