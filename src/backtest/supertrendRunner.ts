/**
 * npm run backtest           — full backtest of the strategy on Delta's own BTCUSD candles (public API, no keys)
 * npm run backtest -- XAUT   — the same on XAUTUSD (gold) with XAUT's settings:
 * summary, long vs short, exits, monthly P&L, sensitivity to the settings, and every trade in a CSV.
 */
import fs from 'node:fs';
import path from 'node:path';
import { configFromArgs } from '../config/index.js';
import { createDeltaBroker } from '../broker/factory.js';
import type { Candle } from '../types.js';
import { fmtTime, timeframeMs } from '../utils/time.js';
import { runSupertrendBacktest, type StBacktestParams, type StBacktestResult, type StTrade } from './supertrendEngine.js';

const config = configFromArgs();

/** Annualised volatility of close-to-close log returns. */
export function realizedVol(candles: Candle[], tfMs: number): number {
  const r: number[] = [];
  for (let i = 1; i < candles.length; i++) r.push(Math.log(candles[i]!.close / candles[i - 1]!.close));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const variance = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(variance * ((365 * 86_400_000) / tfMs));
}

async function download(tf: string): Promise<Candle[]> {
  const tfMs = timeframeMs(tf);
  const endSec = Math.floor(Date.now() / 1000);
  const startSec = endSec - Math.floor((config.BT_DAYS * 86_400_000 + config.ST_WARMUP_CANDLES * tfMs) / 1000);
  const candles = (await createDeltaBroker(config).getCandles(config.ST_FUTURE_SYMBOL, tf, startSec, endSec)).filter(
    (c) => c.time * 1000 + tfMs <= Date.now(),
  );
  if (candles.length < config.ST_WARMUP_CANDLES) throw new Error(`Only ${candles.length} ${tf} candles returned.`);
  return candles;
}

async function main() {
  const tf = config.ST_TIMEFRAME;
  const tfMs = timeframeMs(tf);
  console.log(`Downloading ${config.ST_FUTURE_SYMBOL} ${tf} candles from Delta for ${config.BT_DAYS} days…`);
  const candles = await download(tf);
  const rv = realizedVol(candles, tfMs);
  const first = candles[0]!, last = candles.at(-1)!;

  const lots = config.ST_CONTRACTS;
  const qty = lots * config.BT_CONTRACT_VALUE;
  const base: StBacktestParams = {
    atrPeriod: config.ST_ATR_PERIOD,
    factor: config.ST_FACTOR,
    tfMs,
    useOption: true,
    useBreakEvenStop: true,
    stopBufferPoints: config.ST_STOP_BUFFER_POINTS,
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
  const run = (o: Partial<StBacktestParams> = {}, c = candles) => runSupertrendBacktest(c, { ...base, ...o });
  const mine = run();
  const t = mine.trades;

  // Points = USD per 1 unit of the underlying (its price move). USD = for your LOTS.
  const pts = (usd: number) => Math.round(usd / qty);
  const usd = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;
  const both = (v: number) => `${pts(v).toLocaleString('en-US')} pts (${usd(v)})`;
  const sum = (xs: StTrade[], f: (x: StTrade) => number) => xs.reduce((a, x) => a + f(x), 0);
  const streak = (win: boolean) => {
    let best = 0, cur = 0;
    for (const x of t) {
      cur = x.pnlUsd > 0 === win ? cur + 1 : 0;
      best = Math.max(best, cur);
    }
    return best;
  };
  const days = (last.time - first.time) / 86_400;

  console.log(`
════════════════════════════════════════════════════════════════════════
 BACKTEST — ${tf} Supertrend(${base.atrPeriod}, ${base.factor}) covered call / covered put on ${config.ST_FUTURE_SYMBOL}
════════════════════════════════════════════════════════════════════════
 Period      ${fmtTime(first.time * 1000)} → ${fmtTime(last.time * 1000)} (${days.toFixed(0)} days, ${candles.length} candles)
 ${config.UNDERLYING.padEnd(11)} ${first.close} → ${last.close} (${(((last.close - first.close) / first.close) * 100).toFixed(1)}%), realized vol ${(rv * 100).toFixed(0)}%
 Rules       Trend UP: BUY future + SELL ATM call. Trend DOWN: SELL future + SELL ATM put. Same lots.
             Daily option, bought back ${base.rollMinutes} min before expiry and the next ATM option sold.
             SL = break-even of the payoff ${base.stopBufferPoints ? `± ${base.stopBufferPoints} points` : ''}. Opposite flip = close and reverse.
 Size        ${lots} lot(s) = ${qty} ${config.UNDERLYING} future + ${lots} option lot(s)
 Costs       options Black-Scholes at IV ${(base.iv * 100).toFixed(0)}%, ±${base.halfSpreadPct * 100}% bid/ask, fees ${base.futFeePct * 100}% future / ${base.optFeePct * 100}% option per side
`);

  const s = mine.stats;
  const best = t.reduce((a, x) => (x.pnlUsd > a.pnlUsd ? x : a), t[0]!);
  const worst = t.reduce((a, x) => (x.pnlUsd < a.pnlUsd ? x : a), t[0]!);
  console.log(' RESULT');
  console.table({
    'Net P&L': both(s.totalPnlUsd),
    [`Return on 1 ${config.UNDERLYING} notional`]: `${((s.totalPnlUsd / qty / first.close) * 100).toFixed(1)}%`,
    Trades: `${s.trades} (${(s.trades / (days / 30)).toFixed(1)} per month)`,
    'Win rate': `${(s.winRate * 100).toFixed(0)}% (${s.wins} won, ${s.trades - s.wins} lost)`,
    'Avg win / avg loss': `${pts(s.avgWinUsd)} / ${pts(s.avgLossUsd)} pts`,
    'Profit factor': Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : '∞',
    'Max drawdown': both(-s.maxDrawdownUsd),
    'Best / worst trade': `${pts(best.pnlUsd)} / ${pts(worst.pnlUsd)} pts`,
    'Longest win / loss streak': `${streak(true)} / ${streak(false)} trades`,
    'Premium collected': both(sum(t, (x) => x.premiumUsd)),
    'Fees paid': both(-sum(t, (x) => x.feesUsd)),
    'Options sold (incl. rolls)': `${sum(t, (x) => x.rolls + 1)}`,
    'Avg time in trade': `${s.avgHoldHours.toFixed(0)} h`,
  });

  console.log(' LONG (covered call) vs SHORT (covered put)');
  const side = (d: 'LONG' | 'SHORT') => {
    const xs = t.filter((x) => x.direction === d);
    const w = xs.filter((x) => x.pnlUsd > 0).length;
    return { trades: xs.length, 'win %': xs.length ? ((w / xs.length) * 100).toFixed(0) : '-', 'P&L pts': pts(sum(xs, (x) => x.pnlUsd)), 'premium pts': pts(sum(xs, (x) => x.premiumUsd)) };
  };
  console.table({ LONG: side('LONG'), SHORT: side('SHORT') });

  console.log(' EXITS');
  const exits: Record<string, object> = {};
  for (const [reason, label] of [['STOP_LOSS', 'stop-loss (break-even ± buffer)'], ['REVERSAL', 'opposite Supertrend flip'], ['MANUAL', 'still open at the end']] as const) {
    const xs = t.filter((x) => x.reason === reason);
    if (xs.length) exits[label] = { trades: xs.length, 'P&L pts': pts(sum(xs, (x) => x.pnlUsd)), 'avg pts': pts(sum(xs, (x) => x.pnlUsd) / xs.length) };
  }
  console.table(exits);

  console.log(' MONTHLY P&L (by exit month)');
  const months = new Map<string, StTrade[]>();
  for (const x of t) {
    const k = new Date(x.exitTime).toISOString().slice(0, 7);
    months.set(k, [...(months.get(k) ?? []), x]);
  }
  let cum = 0;
  const monthly: Record<string, object> = {};
  for (const [k, xs] of months) {
    const p = sum(xs, (x) => x.pnlUsd);
    cum += p;
    monthly[k] = { trades: xs.length, won: xs.filter((x) => x.pnlUsd > 0).length, 'P&L pts': pts(p), 'P&L $': usd(p), 'cumulative pts': pts(cum) };
  }
  console.table(monthly);
  const green = [...months.values()].filter((xs) => sum(xs, (x) => x.pnlUsd) > 0).length;
  console.log(` ${green} of ${months.size} months profitable.\n`);

  console.log(' SENSITIVITY — same period, one setting changed at a time');
  const row = (name: string, r: StBacktestResult) => ({
    variant: name,
    trades: r.stats.trades,
    'win %': (r.stats.winRate * 100).toFixed(0),
    'P&L pts': pts(r.stats.totalPnlUsd),
    PF: Number.isFinite(r.stats.profitFactor) ? r.stats.profitFactor.toFixed(2) : '∞',
    'max DD pts': pts(r.stats.maxDrawdownUsd),
    stops: r.stats.byReason.STOP_LOSS ?? 0,
  });
  const b = base.stopBufferPoints;
  const rows = [
    row(`YOUR RULES (SL break-even ± ${b})`, mine),
    ...[0, b / 2, b * 2, b * 3, b * 5].filter((x) => x !== b).map((x) => row(`SL buffer ${x} pts`, run({ stopBufferPoints: x }))),
    row('no SL (exit only on the opposite flip)', run({ useBreakEvenStop: false })),
    row(`option IV = realized vol ${(rv * 100).toFixed(0)}%`, run({ iv: rv })),
    ...[2 / 3, 5 / 6, 4 / 3].map((k) => Math.round(base.iv * k * 100) / 100).map((x) => row(`option IV ${Math.round(x * 100)}%`, run({ iv: x }))),
    ...[0.03, 0.05].map((x) => row(`option bid/ask ±${x * 100}% (wider spread)`, run({ halfSpreadPct: x }))),
    row('IV = realized vol AND ±5% bid/ask (pessimistic)', run({ iv: rv, halfSpreadPct: 0.05 })),
    row('1 strike OTM instead of ATM', run({ strikeSteps: 1 })),
    row('future only, no option (baseline)', run({ useOption: false, useBreakEvenStop: false })),
  ];
  try {
    const h1 = await download('1h');
    rows.push(row('1H Supertrend instead of 4H', runSupertrendBacktest(h1, { ...base, tfMs: timeframeMs('1h') })));
  } catch (e) {
    console.log(` (1H comparison skipped: ${(e as Error).message})`);
  }
  console.table(rows);
  console.log(
    ` Assumptions: Delta has no historical option prices, so options are priced with Black-Scholes at a constant IV.\n` +
      ` The result depends heavily on that IV (see the rows above). Stops are checked on the candle high/low; a gap\n` +
      ` through the stop fills at the candle open. Funding on the perpetual future is not included.\n`,
  );

  const out = path.resolve(`data/supertrend-backtest-trades${config.ASSET === 'BTC' ? '' : `-${config.ASSET.toLowerCase()}`}.csv`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const header = 'direction,entryTime,exitTime,entryPrice,exitPrice,stopAtEntry,rolls,premiumPts,feesPts,reason,pnlPts,pnlUsd';
  const lines = t.map((x) =>
    [x.direction, new Date(x.entryTime).toISOString(), new Date(x.exitTime).toISOString(), x.entryPrice, x.exitPrice,
     x.stopAtEntry?.toFixed(1) ?? '', x.rolls, pts(x.premiumUsd), pts(x.feesUsd), x.reason, pts(x.pnlUsd), x.pnlUsd.toFixed(4)].join(','),
  );
  fs.writeFileSync(out, [header, ...lines].join('\n'));
  console.log(` Every trade: ${out}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
