/**
 * npm run backtest — downloads 1h (Supertrend) and 15m (EMA cross) candles from Delta (public) and compares
 * variants of the strategy.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import { createDeltaBroker } from '../broker/factory.js';
import type { Candle } from '../types.js';
import { fmtTime, timeframeMs } from '../utils/time.js';
import {
  runSupertrendBacktest,
  tradeStats,
  type StBacktestParams,
  type StBacktestResult,
  type StTrade,
} from './supertrendEngine.js';

/** Annualised volatility of close-to-close log returns. */
export function realizedVol(candles: Candle[], tfMs: number): number {
  const r: number[] = [];
  for (let i = 1; i < candles.length; i++) r.push(Math.log(candles[i]!.close / candles[i - 1]!.close));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const variance = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(variance * ((365 * 86_400_000) / tfMs));
}

/** First moment that counts: BT_FROM (UTC midnight) or BT_DAYS before now. Earlier candles only warm up the indicators. */
const fromMs = config.BT_FROM ? Date.parse(`${config.BT_FROM}T00:00:00Z`) : Date.now() - config.BT_DAYS * 86_400_000;

async function download(timeframe: string, warmup: number): Promise<Candle[]> {
  const tfMs = timeframeMs(timeframe);
  const endSec = Math.floor(Date.now() / 1000);
  const startSec = Math.floor((fromMs - warmup * tfMs) / 1000);
  console.log(`Downloading ${config.ST_FUTURE_SYMBOL} ${timeframe} candles since ${fmtTime(fromMs)} (+ ${warmup} for warm-up)…`);
  const candles = (await createDeltaBroker(config).getCandles(config.ST_FUTURE_SYMBOL, timeframe, startSec, endSec)).filter(
    (c) => c.time * 1000 + tfMs <= Date.now(),
  );
  if (candles.length < warmup) throw new Error(`Only ${candles.length} ${timeframe} candles returned.`);
  return candles;
}

async function main() {
  const trendTfMs = timeframeMs(config.ST_TIMEFRAME);
  const entryTfMs = timeframeMs(config.ST_ENTRY_TIMEFRAME);
  const trendCandles = await download(config.ST_TIMEFRAME, config.ST_WARMUP_CANDLES);
  const candles = await download(config.ST_ENTRY_TIMEFRAME, config.ST_ENTRY_WARMUP_CANDLES);
  const rv = realizedVol(candles, entryTfMs);
  console.log(
    `Got ${trendCandles.length} ${config.ST_TIMEFRAME} + ${candles.length} ${config.ST_ENTRY_TIMEFRAME} candles: ` +
      `${fmtTime(candles[0]!.time * 1000)} → ${fmtTime(candles.at(-1)!.time * 1000)} | ` +
      `price ${candles[0]!.close} → ${candles.at(-1)!.close} | realized vol ${(rv * 100).toFixed(0)}%\n`,
  );

  const qty = config.ST_CONTRACTS * config.BT_CONTRACT_VALUE;
  const base: StBacktestParams = {
    atrPeriod: config.ST_ATR_PERIOD,
    factor: config.ST_FACTOR,
    trendTfMs,
    entryTfMs,
    emaFast: config.ST_EMA_FAST,
    emaSlow: config.ST_EMA_SLOW,
    takeProfitPct: config.ST_TAKE_PROFIT_PCT,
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
  const row = (name: string, r: StBacktestResult, signals: number | string = r.signals) => ({
    variant: name,
    trades: r.stats.trades,
    'win %': (r.stats.winRate * 100).toFixed(0),
    'P&L pts': perBtc(r.stats.totalPnlUsd),
    'avg win': perBtc(r.stats.avgWinUsd),
    'avg loss': perBtc(r.stats.avgLossUsd),
    PF: Number.isFinite(r.stats.profitFactor) ? r.stats.profitFactor.toFixed(2) : '∞',
    'max DD pts': perBtc(r.stats.maxDrawdownUsd),
    'hold h': r.stats.avgHoldHours.toFixed(1),
    signals,
    exits: Object.entries(r.stats.byReason).map(([k, v]) => `${k} ${v}`).join(', '),
  });

  // Trades opened during the warm-up candles are left out (the indicators are still settling).
  const run = (over: Partial<StBacktestParams>): StBacktestResult => {
    const r = runSupertrendBacktest(candles, trendCandles, { ...base, ...over });
    const trades = r.trades.filter((t) => t.entryTime >= fromMs);
    return { ...r, trades, stats: tradeStats(trades) };
  };
  const tp = (v: number) => `${(v * 100).toFixed(0)}%`;
  /** "My version": every optional rule on, and the whole-trade take-profit replaced by the option harvest. */
  const MY_RULES: Partial<StBacktestParams> = {
    takeProfitPct: 0,
    optionTpPct: 0.5, // buy back the option at −50% of its value, sell a fresh one
    minMinutesToExpiry: 240, // every option sold has ≥ 4 h left
    crossAtrMin: 0.25, // close beyond EMA slow by ≥ 0.25 × ATR(14) of the 15m candles
    ivRvMin: 1.2, // IV ≥ 1.2 × last day's realized volatility
    cooldownMs: 3_600_000, // 1 h without entries after a stop
    maxStopsPerDay: 3, // no entries for the rest of the UTC day after 3 stops
    exitOnTrendFlip: true, // close when the 1h Supertrend turns against the trade
    stopBufferAtr: 0.25, // stop 0.25 × 1h ATR beyond the break-even
  };
  /** Each rule of MY_RULES added alone to the current rules. */
  const SINGLE: [string, Partial<StBacktestParams>][] = [
    ['+ option harvest at -50% (no trade TP)', { takeProfitPct: 0, optionTpPct: 0.5 }],
    ['+ options with >= 4 h to expiry', { minMinutesToExpiry: 240 }],
    ['+ cross strength >= 0.25 ATR', { crossAtrMin: 0.25 }],
    ['+ IV >= 1.2 x realized vol', { ivRvMin: 1.2 }],
    ['+ 1 h cooldown after a stop', { cooldownMs: 3_600_000 }],
    ['+ max 3 stops a day', { maxStopsPerDay: 3 }],
    ['+ exit on 1h Supertrend flip', { exitOnTrendFlip: true }],
    ['+ stop 0.25 ATR beyond break-even', { stopBufferAtr: 0.25 }],
  ];

  const current = run({});
  const mine = run(MY_RULES);
  const baseline = { useOption: false, useBreakEvenStop: false };
  const rows = [
    row(`CURRENT RULES (${base.strikeSteps} OTM, TP ${tp(base.takeProfitPct)}, IV ${base.iv})`, current),
    row('MY VERSION (all rules below)', mine),
    ...SINGLE.map(([name, over]) => row(`current ${name}`, run(over))),
    row(`current, IV = realized ${rv.toFixed(2)}`, run({ iv: rv })),
    row(`my version, IV = realized ${rv.toFixed(2)}`, run({ ...MY_RULES, iv: rv })),
    row('current, no take-profit', run({ takeProfitPct: 0 })),
    row('future only, signal exit (baseline)', run(baseline)),
  ];
  // The same strategies, year by year (a trade counts in the year it was opened).
  const byYear = (r: StBacktestResult) => {
    const years = new Map<number, StTrade[]>();
    for (const t of r.trades) {
      const y = new Date(t.entryTime).getUTCFullYear();
      years.set(y, [...(years.get(y) ?? []), t]);
    }
    return [...years].map(([y, trades]) => ({ y, r: { ...r, trades, stats: tradeStats(trades) } }));
  };
  const yearRows = [
    ...byYear(current).map(({ y, r }) => row(`${y}: 1 CURRENT RULES`, r, '')),
    ...byYear(mine).map(({ y, r }) => row(`${y}: 2 MY VERSION`, r, '')),
    ...byYear(run(baseline)).map(({ y, r }) => row(`${y}: 3 future only (baseline)`, r, '')),
  ].sort((a, b) => a.variant.localeCompare(b.variant));

  console.log(`P&L in points = USD per 1 BTC of position (× ${qty} BTC for your ${config.ST_CONTRACTS} contract(s)), after fees and bid/ask.`);
  console.log(`\nWhole period (${fmtTime(fromMs)} → now):`);
  console.table(rows);
  console.log('\nBy year:');
  console.table(yearRows);
  console.log(
    `Assumptions: options priced with Black-Scholes at a constant IV (so the IV filter = skip when the last day's ` +
      `realized vol is above IV / 1.2); strikes every ${base.strikeStep}; daily expiry ` +
      `${config.EXPIRY_TIME_UTC} UTC; ±${base.halfSpreadPct * 100}% option bid/ask; fees ${base.futFeePct * 100}% (future) and ` +
      `${base.optFeePct * 100}% of notional (option) per side.\n`,
  );

  const header = 'direction,entryTime,exitTime,entryPrice,exitPrice,stopAtEntry,rolls,premiumUsd,feesUsd,reason,pnlUsd';
  for (const [file, r] of [['supertrend-backtest-trades.csv', current], ['supertrend-backtest-trades-my-version.csv', mine]] as const) {
    const out = path.resolve('data', file);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const lines = r.trades.map((t) =>
      [t.direction, new Date(t.entryTime).toISOString(), new Date(t.exitTime).toISOString(), t.entryPrice, t.exitPrice,
       t.stopAtEntry?.toFixed(1) ?? '', t.rolls, t.premiumUsd.toFixed(4), t.feesUsd.toFixed(4), t.reason, t.pnlUsd.toFixed(4)].join(','),
    );
    fs.writeFileSync(out, [header, ...lines].join('\n'));
    console.log(`Trades written to ${out}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
