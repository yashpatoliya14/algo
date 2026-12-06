/** npm run backtest — downloads candles from Delta (public) and replays the strategy. */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import { createDeltaBroker } from '../broker/factory.js';
import { timeframeMs, fmtTime } from '../utils/time.js';
import { runBacktest } from './engine.js';

async function main() {
  const tfMs = timeframeMs(config.TIMEFRAME);
  const endSec = Math.floor(Date.now() / 1000);
  const startSec = endSec - Math.floor((config.BT_DAYS * 86_400_000 + config.EMA_SLOW * 3 * tfMs) / 1000);

  console.log(`Downloading ${config.CANDLE_SYMBOL} ${config.TIMEFRAME} candles for ${config.BT_DAYS} days from ${config.deltaBaseUrl}…`);
  const broker = createDeltaBroker(config);
  const candles = (await broker.getCandles(config.CANDLE_SYMBOL, config.TIMEFRAME, startSec, endSec)).filter(
    (c) => c.time * 1000 + tfMs <= Date.now(),
  );
  if (candles.length < config.EMA_SLOW + 5) throw new Error(`Only ${candles.length} candles returned.`);
  console.log(`Got ${candles.length} candles: ${fmtTime(candles[0]!.time * 1000)} → ${fmtTime(candles.at(-1)!.time * 1000)}\n`);

  const res = runBacktest(candles, {
    emaFast: config.EMA_FAST,
    emaSlow: config.EMA_SLOW,
    tfMs,
    minRR: config.MIN_RR,
    tpPct: config.TP_PCT,
    slPct: config.SL_PCT,
    maxStrikeSteps: config.MAX_STRIKE_STEPS,
    strikeStep: config.BT_STRIKE_STEP,
    dteDays: config.BT_DTE_DAYS,
    iv: config.BT_IV,
    riskFree: 0,
    halfSpreadPct: config.BT_HALF_SPREAD_PCT,
    expiryExitMinutes: config.EXPIRY_EXIT_MINUTES,
    contractValue: config.BT_CONTRACT_VALUE,
    contracts: config.CONTRACTS,
  });

  const s = res.stats;
  const usd = (v: number) => `${v >= 0 ? '' : '-'}$${Math.abs(v).toFixed(2)}`;
  console.log('──────── Backtest summary ────────');
  console.log(`Signals              : ${res.signals}  (skipped: ${res.skipped} — no strike met R:R)`);
  console.log(`Trades               : ${s.trades}`);
  console.log(`Win rate             : ${(s.winRate * 100).toFixed(1)}%  (${s.wins} wins)`);
  console.log(`Total P&L            : ${usd(s.totalPnlUsd)}  (${config.CONTRACTS} contract(s) × ${config.BT_CONTRACT_VALUE} ${config.UNDERLYING})`);
  console.log(`Average P&L / trade  : ${usd(s.avgPnlUsd)}`);
  console.log(`Max drawdown         : ${usd(s.maxDrawdownUsd)}`);
  console.log(`Exits by reason      : ${Object.entries(s.byReason).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  console.log(`Assumptions          : IV ${config.BT_IV}, strike step ${config.BT_STRIKE_STEP}, ${config.BT_DTE_DAYS}d expiry, ±${config.BT_HALF_SPREAD_PCT * 100}% bid/ask\n`);

  console.log('Last 15 trades:');
  console.table(
    res.trades.slice(-15).map((t) => ({
      type: t.type,
      entry: fmtTime(t.entryTime).slice(0, 16),
      exit: fmtTime(t.exitTime).slice(0, 16),
      strikes: `${t.longStrike}/${t.shortStrike}`,
      debit: t.debit.toFixed(1),
      exitVal: t.exitValue.toFixed(1),
      'R:R': `1:${t.rr.toFixed(2)}`,
      reason: t.reason,
      pnl: usd(t.pnlUsd),
    })),
  );

  const out = path.resolve('data/backtest-trades.csv');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const header = 'type,entryTime,exitTime,entrySpot,exitSpot,longStrike,shortStrike,debit,exitValue,rr,reason,pnlUsd';
  const rows = res.trades.map((t) =>
    [t.type, new Date(t.entryTime).toISOString(), new Date(t.exitTime).toISOString(), t.entrySpot, t.exitSpot,
     t.longStrike, t.shortStrike, t.debit.toFixed(4), t.exitValue.toFixed(4), t.rr.toFixed(3), t.reason, t.pnlUsd.toFixed(4)].join(','),
  );
  fs.writeFileSync(out, [header, ...rows].join('\n'));
  console.log(`\nAll trades written to ${out}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
