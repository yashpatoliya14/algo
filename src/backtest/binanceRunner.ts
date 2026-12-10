/**
 * npm run backtest:binance — 3 years (BT_YEARS) of Binance BTCUSDT candles, two strategies.
 * npm run backtest:delta   — the same on Delta Exchange India BTCUSD candles, 2 years by default.
 *   A. Directional option selling (video): 1h Supertrend, sell an ATM monthly CALL in a downtrend / PUT in an
 *      uptrend, take-profit at 70% of the premium, stop-loss at 2× the premium, roll with 15 days left.
 *   B. This bot's current rules: 15m EMA 9/15 cross with the 1h Supertrend, future + short daily option.
 * Prints trades, win rate, P&L by year and by month, and writes CSVs to data/.
 *
 * Settings (environment variables): BT_YEARS=3 (Delta: 2)  BT_SIZE_BTC=0.1  BT_SYMBOL=BTCUSDT (Delta: ST_FUTURE_SYMBOL)
 *   OS_TP=0.7  OS_SL=2  OS_ROLL_DAYS=15  OS_IV_MULT=1  OS_STRIKE_STEP=500  OS_HALF_SPREAD=0.015
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import type { Candle } from '../types.js';
import { fmtTime, timeframeMs } from '../utils/time.js';
import { createDeltaBroker } from '../broker/factory.js';
import { binanceCandles, cachedCandles } from './binance.js';
import { runOptionSellBacktest, type OsParams } from './optionSellEngine.js';
import { runSupertrendBacktest, tradeStats, type StBacktestParams } from './supertrendEngine.js';

const env = (name: string, def: number) => {
  const v = process.env[name];
  const n = v === undefined || v === '' ? def : Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
};
const DAY_MS = 86_400_000;
const SOURCE = (process.argv[2] || process.env.BT_SOURCE || 'binance').toLowerCase();
if (SOURCE !== 'binance' && SOURCE !== 'delta') throw new Error(`Unknown data source "${SOURCE}" (binance or delta)`);
const DELTA = SOURCE === 'delta';
const YEARS = env('BT_YEARS', DELTA ? 2 : 3);
const SIZE = env('BT_SIZE_BTC', 0.1);
const SYMBOL = process.env.BT_SYMBOL || (DELTA ? config.ST_FUTURE_SYMBOL : 'BTCUSDT');

/** Closed candles from startMs to now from the chosen exchange (cached in data/<source>/). */
function candlesFrom(interval: string, startMs: number): Promise<Candle[]> {
  if (!DELTA) return binanceCandles(SYMBOL, interval, startMs);
  const tfMs = timeframeMs(interval);
  const file = path.resolve('data', 'delta', `${SYMBOL}-${interval}.json`);
  return cachedCandles(file, tfMs, startMs, (fromMs, toMs) =>
    createDeltaBroker(config).getCandles(SYMBOL, interval, Math.floor(fromMs / 1000), Math.floor(toMs / 1000)),
  );
}

interface T {
  entryTime: number;
  exitTime: number;
  pnlUsd: number;
  reason: string;
}

const usd = (v: number) => `${v < 0 ? '-' : '+'}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`;
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** Trades grouped by the month (or year) they were closed in. */
function group(trades: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const t of trades) m.set(key(t), [...(m.get(key(t)) ?? []), t]);
  return m;
}
const monthKey = (t: T) => new Date(t.exitTime).toISOString().slice(0, 7);
const yearKey = (t: T) => new Date(t.exitTime).toISOString().slice(0, 4);

function summary(name: string, trades: T[]) {
  const s = tradeStats(trades);
  const months = group(trades, monthKey);
  const green = [...months.values()].filter((ts) => ts.reduce((a, t) => a + t.pnlUsd, 0) > 0).length;
  return {
    strategy: name,
    trades: s.trades,
    'win rate': pct(s.winRate),
    'total P&L': usd(s.totalPnlUsd),
    'avg win': usd(s.avgWinUsd),
    'avg loss': usd(s.avgLossUsd),
    'max drawdown': usd(-s.maxDrawdownUsd),
    'green months': `${green}/${months.size}`,
    exits: Object.entries(s.byReason).map(([k, v]) => `${k} ${v}`).join(', '),
  };
}

/** One row per period (month or year) with trades, win rate and P&L of each strategy side by side. */
function table(strategies: [string, T[]][], key: (t: T) => string) {
  const groups = strategies.map(([, ts]) => group(ts, key));
  const keys = [...new Set(groups.flatMap((g) => [...g.keys()]))].sort();
  return keys.map((k) => {
    const row: Record<string, string | number> = { period: k };
    strategies.forEach(([name], i) => {
      const ts = groups[i]!.get(k) ?? [];
      const s = tradeStats(ts);
      row[`${name} trades`] = s.trades;
      row[`${name} win`] = s.trades ? pct(s.winRate) : '-';
      row[`${name} P&L`] = usd(s.totalPnlUsd);
    });
    return row;
  });
}

async function main() {
  const fromMs = Date.UTC(new Date().getUTCFullYear() - YEARS, new Date().getUTCMonth(), new Date().getUTCDate());
  const exchange = DELTA ? 'Delta Exchange India' : 'Binance';
  console.log(`Downloading ${SYMBOL} 15m, 1h and 4h candles from ${exchange} since ${fmtTime(fromMs)} (cached in data/${SOURCE}/)…`);
  const h1 = await candlesFrom('1h', fromMs - 60 * DAY_MS); // 60 days to warm up the Supertrend and the vol
  const m15 = await candlesFrom('15m', fromMs - 5 * DAY_MS);
  const h4 = await candlesFrom('4h', fromMs - 120 * DAY_MS);
  for (const [tf, c] of [['1h', h1], ['15m', m15], ['4h', h4]] as const) {
    if (!c.length) throw new Error(`${exchange} returned no ${tf} candles for ${SYMBOL}.`);
    if (c[0]!.time * 1000 > fromMs + 7 * DAY_MS)
      console.log(`  Note: ${exchange} ${tf} history starts only at ${fmtTime(c[0]!.time * 1000)}; the results start there.`);
  }
  const first = (c: Candle[]) => fmtTime(c[0]!.time * 1000);
  console.log(
    `Got ${h1.length} 1h candles (${first(h1)} →) and ${m15.length} 15m candles (${first(m15)} →); ` +
      `BTC ${h1.find((c) => c.time * 1000 >= fromMs)?.close} → ${h1.at(-1)!.close}\n`,
  );
  const counted = <X extends T>(ts: X[]) => ts.filter((t) => t.entryTime >= fromMs);

  // A. Directional option selling.
  const os: OsParams = {
    atrPeriod: config.ST_ATR_PERIOD,
    factor: config.ST_FACTOR,
    tfMs: timeframeMs('1h'),
    tpPct: env('OS_TP', 0.7),
    slMult: env('OS_SL', 2),
    rollDays: env('OS_ROLL_DAYS', 15),
    expiryHourUtc: Number(config.EXPIRY_TIME_UTC.slice(0, 2)),
    strikeStep: env('OS_STRIKE_STEP', 500),
    volDays: 30,
    ivMult: env('OS_IV_MULT', 1),
    ivFloor: 0.3,
    halfSpreadPct: env('OS_HALF_SPREAD', 0.015),
    optFeePct: config.ST_BT_OPT_FEE_PCT,
    feeCapPct: 0.1,
    qty: SIZE,
  };
  const optionSell = counted(runOptionSellBacktest(h1, os));
  const optionSellRichIv = counted(runOptionSellBacktest(h1, { ...os, ivMult: os.ivMult * 1.2 }));
  const optionSell4h = counted(runOptionSellBacktest(h4, { ...os, tfMs: timeframeMs('4h') }));

  // B. The bot's current rules.
  const st: StBacktestParams = {
    atrPeriod: config.ST_ATR_PERIOD,
    factor: config.ST_FACTOR,
    trendTfMs: timeframeMs('1h'),
    entryTfMs: timeframeMs('15m'),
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
    qty: SIZE,
  };
  const bot = counted(runSupertrendBacktest(m15, h1, st).trades);

  const A = 'A option-sell';
  const B = 'B bot';
  console.log(`P&L in USD for ${SIZE} BTC per trade (${Math.round(SIZE / config.BT_CONTRACT_VALUE)} Delta lots), after fees and bid/ask.`);
  console.log(`A trade counts in the month/year it was CLOSED.\n\nSUMMARY (${fmtTime(fromMs)} → now)`);
  console.table([
    summary(`A: option selling (IV = 30d realized × ${os.ivMult})`, optionSell),
    summary(`A: same, options 20% dearer (IV × ${(os.ivMult * 1.2).toFixed(1)})`, optionSellRichIv),
    summary('A: same, Supertrend on 4h instead of 1h', optionSell4h),
    summary(`B: bot rules (EMA ${config.ST_EMA_FAST}/${config.ST_EMA_SLOW} + Supertrend, IV ${config.ST_BT_IV})`, bot),
  ]);
  console.log('\nYEARLY P&L');
  console.table(table([[A, optionSell], ['A 4h', optionSell4h], [B, bot]], yearKey));
  console.log('\nMONTHLY P&L');
  const monthly = table([[A, optionSell], [B, bot]], monthKey);
  console.table(monthly);
  console.log(
    `Assumptions: ${exchange} ${SYMBOL} prices${DELTA ? '' : " (Delta's BTCUSD tracks it closely)"}. No historical option prices are available, so ` +
      `options are Black-Scholes. A: ATM monthly (last Friday, ${config.EXPIRY_TIME_UTC} UTC), strikes every ${os.strikeStep}, ` +
      `IV = 30-day realized vol × ${os.ivMult} (min ${os.ivFloor}), ±${os.halfSpreadPct * 100}% bid/ask, fee ` +
      `${os.optFeePct * 100}% of notional per side capped at ${os.feeCapPct * 100}% of the premium. TP/SL checked on 1h highs/lows.`,
  );

  fs.mkdirSync(path.resolve('data'), { recursive: true });
  const csv = (rows: Record<string, unknown>[]) =>
    [Object.keys(rows[0] ?? {}).join(','), ...rows.map((r) => Object.values(r).join(','))].join('\n');
  const files: [string, Record<string, unknown>[]][] = [
    [`${SOURCE}-backtest-monthly.csv`, monthly],
    [
      `${SOURCE}-backtest-option-sell-trades.csv`,
      optionSell.map((t) => ({
        type: t.type,
        strike: t.strike,
        expiry: new Date(t.expiryMs).toISOString().slice(0, 10),
        entry: new Date(t.entryTime).toISOString(),
        exit: new Date(t.exitTime).toISOString(),
        entrySpot: t.entrySpot,
        exitSpot: t.exitSpot,
        premium: t.premium.toFixed(1),
        exitPrice: t.exitPrice.toFixed(1),
        iv: t.iv.toFixed(2),
        reason: t.reason,
        pnlUsd: t.pnlUsd.toFixed(2),
      })),
    ],
    [
      `${SOURCE}-backtest-bot-trades.csv`,
      bot.map((t) => ({
        direction: t.direction,
        entry: new Date(t.entryTime).toISOString(),
        exit: new Date(t.exitTime).toISOString(),
        entryPrice: t.entryPrice,
        exitPrice: t.exitPrice,
        reason: t.reason,
        pnlUsd: t.pnlUsd.toFixed(2),
      })),
    ],
  ];
  for (const [file, rows] of files) {
    fs.writeFileSync(path.resolve('data', file), csv(rows));
    console.log(`Written data/${file}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
