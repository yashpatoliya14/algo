/**
 * npm run test:connection
 *
 * Read-only health check. It NEVER places orders. Steps:
 *   1. Config             – settings + .env parsed, which URL / mode / keys
 *   2. Public API         – Delta reachable, latency, clock skew (signatures expire after ~5s)
 *   3. Candles+Supertrend – last closed candle, Supertrend line, trend, recent flips
 *   4. Option chain       – nearest expiry, dry-run of both trades: option sold, break-even stop, Delta stop
 *   5. Auth          – signed calls: wallet balances + open positions (only if API keys set)
 *   6. State file    – data folder writable
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import { createDeltaBroker } from '../broker/factory.js';
import { DeltaApiError } from '../broker/delta/DeltaClient.js';
import { fetchClosedCandles } from '../data/candles.js';
import { detectEmaCross, detectFlip, entrySignal } from '../strategy/supertrendSignal.js';
import { nearestExpiry, pickShortOption } from '../strategy/coveredBuilder.js';
import { breakEvenStop } from '../strategy/payoff.js';
import type { OptionQuote, Signal } from '../types.js';
import { fmtTime } from '../utils/time.js';

const c = {
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

let passed = 0;
let failed = 0;
let warned = 0;
const ok = (m: string) => (passed++, console.log(`  ${c.green('✔')} ${m}`));
const fail = (m: string) => (failed++, console.log(`  ${c.red('✖')} ${m}`));
const warn = (m: string) => (warned++, console.log(`  ${c.yellow('!')} ${m}`));
const info = (m: string) => console.log(`    ${c.dim(m)}`);
const section = (n: number, t: string) => console.log(`\n${c.bold(`${n}. ${t}`)}`);
const mask = (s: string) => (s.length <= 8 ? '****' : `${s.slice(0, 4)}…${s.slice(-4)}`);

function authHint(err: unknown): string {
  if (!(err instanceof DeltaApiError)) return '';
  const code = String(err.code ?? '').toLowerCase();
  if (code.includes('ip')) return 'Your IP is not whitelisted for this API key — add it in Delta → API Keys.';
  if (code.includes('expired')) return 'Signature expired — your PC clock is off. Sync Windows time (Settings → Time → Sync now).';
  if (code.includes('signature')) return 'Signature mismatch — check DELTA_API_SECRET (no spaces/quotes).';
  if (code.includes('key') || err.status === 401)
    return (
      `Delta does not know this API key: it was deleted/regenerated, not activated, copied wrong, or made on another site. ` +
      `Create a new key on ${config.DELTA_ENV === 'testnet' ? 'TESTNET (testnet.delta.exchange, India)' : 'india.delta.exchange'} and put key + secret in .env.`
    );
  if (err.status === 403) return 'Key lacks permission — enable "Read Data" (and "Trading" for live mode).';
  return '';
}

async function main() {
  console.log(c.bold('\nDelta Exchange connection test  (read-only — no orders are placed)'));
  const broker = createDeltaBroker(config);

  // 1 ─────────────────────────────────────────────
  section(1, 'Configuration');
  ok(`Config loaded — MODE=${config.MODE}, DELTA_ENV=${config.DELTA_ENV}`);
  info(`base URL     : ${config.deltaBaseUrl}`);
  info(`signal       : Supertrend(${config.ST_ATR_PERIOD},${config.ST_FACTOR}) on ${config.ST_FUTURE_SYMBOL} ${config.ST_TIMEFRAME}`);
  info(
    `trade        : ${config.ST_CONTRACTS}x ${config.ST_FUTURE_SYMBOL} + short ${config.UNDERLYING} option ` +
      `${config.ST_STRIKE_STEPS ? `${config.ST_STRIKE_STEPS} strike(s) OTM` : 'ATM'}, stop at break-even`,
  );
  if (config.hasApiKeys) info(`API key      : ${mask(config.DELTA_API_KEY)}`);
  else warn('No API keys in .env — auth checks will be skipped (paper mode still works).');
  if (config.MODE === 'live' && !config.hasApiKeys) fail('MODE=live but API keys are missing.');

  // 2 ─────────────────────────────────────────────
  section(2, 'Public API');
  let spot = 0;
  try {
    const res = await broker.client.get<any>(`/v2/tickers/${config.ST_FUTURE_SYMBOL}`);
    spot = Number(res.result?.spot_price) || Number(res.result?.mark_price) || 0;
    ok(`Reached Delta in ${res.latencyMs} ms — ${config.ST_FUTURE_SYMBOL} spot ${spot}, mark ${res.result?.mark_price}`);
    if (res.serverDate) {
      const skew = (Date.now() - res.serverDate.getTime()) / 1000;
      const msg = `Clock skew vs server ≈ ${skew.toFixed(1)}s`;
      if (Math.abs(skew) > 3) warn(`${msg} — signed requests may fail (limit ~5s). Sync your system clock.`);
      else ok(msg);
    }
  } catch (err) {
    fail(`Cannot reach ${config.deltaBaseUrl}: ${(err as Error).message}`);
    info('Check internet / firewall / DELTA_ENV, and that ST_FUTURE_SYMBOL exists on this environment.');
  }

  // 3 ─────────────────────────────────────────────
  section(3, `Candles + Supertrend (${config.ST_TIMEFRAME}) + EMA ${config.ST_EMA_FAST}/${config.ST_EMA_SLOW} (${config.ST_ENTRY_TIMEFRAME})`);
  try {
    const { ST_ATR_PERIOD: period, ST_FACTOR: factor } = config;
    const candles = await fetchClosedCandles(broker, config.ST_FUTURE_SYMBOL, config.ST_TIMEFRAME, config.ST_WARMUP_CANDLES);
    if (candles.length < period * 3) {
      fail(`Only ${candles.length} closed candles returned — not enough for Supertrend(${period},${factor}).`);
    } else {
      const last = candles.at(-1)!;
      const x = detectFlip(candles, period, factor);
      ok(`${candles.length} closed candles, last = ${fmtTime(last.time * 1000)} close ${last.close}`);
      info(`Supertrend = ${x.line.toFixed(1)}   trend = ${x.trend}   flip on last candle = ${x.signal ?? 'none'}`);
      const recent: string[] = [];
      for (let i = period + 2; i <= candles.length; i++) {
        const f = detectFlip(candles.slice(0, i), period, factor).signal;
        if (f) recent.push(`${fmtTime(candles[i - 1]!.time * 1000)} ${f}`);
      }
      info(`recent flips: ${recent.slice(-4).join(' | ') || 'none in window'}`);

      const { ST_EMA_FAST: fast, ST_EMA_SLOW: slow, ST_ENTRY_TIMEFRAME: etf } = config;
      const entry = await fetchClosedCandles(broker, config.ST_FUTURE_SYMBOL, etf, config.ST_ENTRY_WARMUP_CANDLES);
      if (entry.length < slow + 2) {
        fail(`Only ${entry.length} closed ${etf} candles returned — not enough for EMA ${fast}/${slow}.`);
      } else {
        const e = detectEmaCross(entry, fast, slow);
        ok(`${entry.length} closed ${etf} candles, last = ${fmtTime(entry.at(-1)!.time * 1000)}`);
        info(
          `EMA${fast} = ${e.fast.toFixed(1)}   EMA${slow} = ${e.slow.toFixed(1)}   cross on last candle = ${e.cross ?? 'none'}   ` +
            `signal now = ${entrySignal(e.cross, x.trend) ?? 'none'}`,
        );
        const crosses: string[] = [];
        for (let i = slow + 2; i <= entry.length; i++) {
          const c = detectEmaCross(entry.slice(0, i), fast, slow).cross;
          if (c) crosses.push(`${fmtTime(entry[i - 1]!.time * 1000)} ${c}`);
        }
        info(`recent EMA crosses: ${crosses.slice(-4).join(' | ') || 'none in window'}`);
      }
    }
  } catch (err) {
    fail(`Candle fetch failed: ${(err as Error).message}`);
  }

  // 4 ─────────────────────────────────────────────
  section(4, `Option chain (${config.UNDERLYING}) + dry-run trades`);
  try {
    const chain = await broker.getOptionChain(config.UNDERLYING);
    if (!chain.length) throw new Error(`no ${config.UNDERLYING} options returned`);
    const expiries = [...new Set(chain.map((q) => q.expiry.getTime()))].sort((a, b) => a - b);
    ok(`${chain.length} option contracts across ${expiries.length} expiries`);
    info(`expiries: ${expiries.slice(0, 6).map((t) => fmtTime(t).slice(0, 10)).join(', ')}${expiries.length > 6 ? ' …' : ''}`);

    const expiry = nearestExpiry(chain, Date.now(), config.ST_MIN_MINUTES_TO_EXPIRY);
    if (!expiry) {
      fail(`No expiry with >= ${config.ST_MIN_MINUTES_TO_EXPIRY} min left (ST_MIN_MINUTES_TO_EXPIRY).`);
    } else {
      ok(`Nearest expiry ${fmtTime(expiry)} (at least ${config.ST_MIN_MINUTES_TO_EXPIRY} min left)`);
      const future = await broker.getTicker(config.ST_FUTURE_SYMBOL);
      for (const signal of ['BUY', 'SELL'] as Signal[]) dryRun(signal, chain, future.mark);
    }
  } catch (err) {
    fail(`Option chain failed: ${(err as Error).message}`);
  }

  // 5 ─────────────────────────────────────────────
  section(5, 'Authenticated API');
  if (!config.hasApiKeys) {
    warn('Skipped — set DELTA_API_KEY and DELTA_API_SECRET to test.');
  } else {
    try {
      const balances = await broker.getBalances();
      const nonZero = balances.filter((b) => b.balance !== 0);
      ok(`API key valid — ${balances.length} wallet assets`);
      for (const b of nonZero) info(`${b.asset.padEnd(6)} balance ${b.balance}  available ${b.available}`);
      if (!nonZero.length) warn('All balances are zero — fund the account before live trading.');
    } catch (err) {
      fail(`Wallet balances failed: ${(err as Error).message}`);
      const hint = authHint(err);
      if (hint) info(hint);
    }
    try {
      const positions = await broker.getPositions();
      ok(`Positions endpoint OK — ${positions.length} open position(s)`);
      for (const p of positions) info(`${p.symbol}  size ${p.size}  entry ${p.entryPrice}`);
    } catch (err) {
      fail(`Positions failed: ${(err as Error).message}`);
    }
  }

  // 6 ─────────────────────────────────────────────
  section(6, 'State storage');
  try {
    const dir = path.dirname(path.resolve(config.ST_STATE_FILE));
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    ok(`${dir} is writable`);
    if (fs.existsSync(config.ST_STATE_FILE)) {
      const s = JSON.parse(fs.readFileSync(config.ST_STATE_FILE, 'utf8'));
      info(`state: ${s.position ? `${s.position.direction} open` : 'flat'}, ${s.trades?.length ?? 0} closed trades`);
    }
  } catch (err) {
    fail(`State folder not writable: ${(err as Error).message}`);
  }

  console.log(
    `\n${c.bold('Result:')} ${c.green(`${passed} passed`)}, ${warned ? c.yellow(`${warned} warnings`) : '0 warnings'}, ${
      failed ? c.red(`${failed} failed`) : '0 failed'
    }\n`,
  );
  process.exit(failed ? 1 : 0);
}

/** What the bot would do on a flip right now (per 1 BTC; nothing is ordered). */
function dryRun(signal: Signal, chain: OptionQuote[], futurePrice: number) {
  const label = signal === 'BUY' ? 'Bullish flip: BUY future + SELL call' : 'Bearish flip: SELL future + SELL put';
  const res = pickShortOption(signal, chain, futurePrice, Date.now(), {
    strikeSteps: config.ST_STRIKE_STEPS,
    minMinutesToExpiry: config.ST_MIN_MINUTES_TO_EXPIRY,
    maxBidAskPct: config.MAX_BID_ASK_PCT,
    minOi: config.MIN_OI,
  });
  if (!res.ok) {
    warn(`${label}: no trade — ${res.reason}`);
    return;
  }
  const o = res.option;
  const direction = signal === 'BUY' ? 'LONG' : 'SHORT';
  const stop = breakEvenStop(
    [
      { kind: 'FUTURE', side: signal, price: futurePrice, qty: 1 },
      { kind: o.type, side: 'SELL', price: o.bid, strike: o.strike, qty: 1 },
    ],
    0,
    direction,
    futurePrice,
  );
  const buf = config.ST_EXCHANGE_STOP_BUFFER_PCT;
  const deltaStop = stop === null ? null : stop * (direction === 'LONG' ? 1 - buf : 1 + buf);
  ok(`${label} (future ${futurePrice})`);
  info(`SELL ${o.symbol.padEnd(22)} bid ${o.bid}  ask ${o.ask}`);
  info(
    `break-even stop ${stop?.toFixed(1) ?? 'none'}` +
      (config.ST_EXCHANGE_STOP && deltaStop !== null ? `   Delta stop ≈ ${deltaStop.toFixed(1)}` : ''),
  );
}

main().catch((err) => {
  console.error(c.red(`\nUnexpected error: ${(err as Error).stack ?? err}`));
  process.exit(1);
});
