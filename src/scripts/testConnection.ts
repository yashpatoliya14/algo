/**
 * npm run test:connection
 *
 * Read-only health check. It NEVER places orders. Steps:
 *   1. Config        – .env parsed, which URL / mode / keys
 *   2. Public API    – Delta reachable, latency, clock skew (signatures expire after ~5s)
 *   3. Candles + EMA – last closed 4H candle, EMA9/EMA15, trend, crossover on last candle
 *   4. Option chain  – expiries, chosen expiry, dry-run Bull Call + Bear Put spreads with R:R
 *   5. Auth          – signed calls: wallet balances + open positions (only if API keys set)
 *   6. State file    – data folder writable
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import { createDeltaBroker } from '../broker/factory.js';
import { DeltaApiError } from '../broker/delta/DeltaClient.js';
import type { DeltaBroker } from '../broker/delta/DeltaBroker.js';
import { fetchClosedCandles } from '../data/candles.js';
import { detectCross } from '../strategy/signal.js';
import { buildSpread, selectExpiry } from '../strategy/spreadBuilder.js';
import { riskLevels } from '../strategy/exitRules.js';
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
    return `Invalid API key — make sure the key was created on ${config.DELTA_ENV === 'testnet' ? 'TESTNET' : 'PRODUCTION (india.delta.exchange)'} and matches DELTA_ENV.`;
  if (err.status === 403) return 'Key lacks permission — enable "Read Data" (and "Trading" for live mode).';
  return '';
}

async function main() {
  console.log(c.bold('\nDelta Exchange connection test  (read-only — no orders are placed)'));
  const broker = createDeltaBroker(config);

  // 1 ─────────────────────────────────────────────
  section(1, 'Configuration');
  ok(`.env loaded — MODE=${config.MODE}, DELTA_ENV=${config.DELTA_ENV}`);
  info(`base URL     : ${config.deltaBaseUrl}`);
  info(`signal       : EMA${config.EMA_FAST}/EMA${config.EMA_SLOW} on ${config.CANDLE_SYMBOL} ${config.TIMEFRAME}`);
  info(`options      : ${config.UNDERLYING}, MIN_RR 1:${config.MIN_RR}, TP ${config.TP_PCT * 100}% of max profit, ${config.CONTRACTS} contract(s)`);
  if (config.hasApiKeys) info(`API key      : ${mask(config.DELTA_API_KEY)}`);
  else warn('No API keys in .env — auth checks will be skipped (paper mode still works).');
  if (config.MODE === 'live' && !config.hasApiKeys) fail('MODE=live but API keys are missing.');

  // 2 ─────────────────────────────────────────────
  section(2, 'Public API');
  let spot = 0;
  try {
    const res = await broker.client.get<any>(`/v2/tickers/${config.CANDLE_SYMBOL}`);
    spot = Number(res.result?.spot_price) || Number(res.result?.mark_price) || 0;
    ok(`Reached Delta in ${res.latencyMs} ms — ${config.CANDLE_SYMBOL} spot ${spot}, mark ${res.result?.mark_price}`);
    if (res.serverDate) {
      const skew = (Date.now() - res.serverDate.getTime()) / 1000;
      const msg = `Clock skew vs server ≈ ${skew.toFixed(1)}s`;
      if (Math.abs(skew) > 3) warn(`${msg} — signed requests may fail (limit ~5s). Sync your system clock.`);
      else ok(msg);
    }
  } catch (err) {
    fail(`Cannot reach ${config.deltaBaseUrl}: ${(err as Error).message}`);
    info('Check internet / firewall / DELTA_ENV, and that CANDLE_SYMBOL exists on this environment.');
  }

  // 3 ─────────────────────────────────────────────
  section(3, `Candles + EMA (${config.TIMEFRAME})`);
  try {
    const candles = await fetchClosedCandles(broker, config.CANDLE_SYMBOL, config.TIMEFRAME, config.WARMUP_CANDLES);
    if (candles.length < config.EMA_SLOW + 2) {
      fail(`Only ${candles.length} closed candles returned — not enough for EMA${config.EMA_SLOW}.`);
    } else {
      const last = candles.at(-1)!;
      const x = detectCross(candles.map((k) => k.close), config.EMA_FAST, config.EMA_SLOW);
      ok(`${candles.length} closed candles, last = ${fmtTime(last.time * 1000)} close ${last.close}`);
      info(`EMA${config.EMA_FAST} = ${x.fastNow.toFixed(2)}   EMA${config.EMA_SLOW} = ${x.slowNow.toFixed(2)}`);
      info(`trend = ${x.trend}   crossover on last candle = ${x.signal ?? 'none'}`);
      // Last few crossovers for context.
      const closes = candles.map((k) => k.close);
      const recent: string[] = [];
      for (let i = config.EMA_SLOW + 1; i <= closes.length; i++) {
        const s = detectCross(closes.slice(0, i), config.EMA_FAST, config.EMA_SLOW).signal;
        if (s) recent.push(`${fmtTime(candles[i - 1]!.time * 1000)} ${s}`);
      }
      info(`recent signals: ${recent.slice(-4).join(' | ') || 'none in window'}`);
    }
  } catch (err) {
    fail(`Candle fetch failed: ${(err as Error).message}`);
  }

  // 4 ─────────────────────────────────────────────
  section(4, `Option chain (${config.UNDERLYING}) + dry-run spreads`);
  try {
    const chain = await broker.getOptionChain(config.UNDERLYING);
    if (!chain.length) throw new Error(`no ${config.UNDERLYING} options returned`);
    const expiries = [...new Set(chain.map((q) => q.expiry.getTime()))].sort((a, b) => a - b);
    ok(`${chain.length} option contracts across ${expiries.length} expiries`);
    info(`expiries: ${expiries.slice(0, 6).map((t) => fmtTime(t).slice(0, 10)).join(', ')}${expiries.length > 6 ? ' …' : ''}`);

    const expiry = selectExpiry(chain, Date.now(), config.EXPIRY_MIN_HOURS);
    if (!expiry) {
      fail(`No expiry with >= ${config.EXPIRY_MIN_HOURS}h left (EXPIRY_MIN_HOURS).`);
    } else {
      ok(`Selected expiry ${fmtTime(expiry)} (nearest with >= ${config.EXPIRY_MIN_HOURS}h left)`);
      const expChain = chain.filter((q) => q.expiry.getTime() === expiry.getTime());
      if (!spot) spot = await broker.getSpotPrice(config.CANDLE_SYMBOL);
      for (const signal of ['BUY', 'SELL'] as Signal[]) await dryRun(signal, expChain, spot, broker);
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
    const dir = path.dirname(path.resolve(config.STATE_FILE));
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    ok(`${dir} is writable`);
    if (fs.existsSync(config.STATE_FILE)) {
      const s = JSON.parse(fs.readFileSync(config.STATE_FILE, 'utf8'));
      info(`state: ${s.position ? `${s.position.type} open` : 'flat'}, ${s.trades?.length ?? 0} closed trades`);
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

async function dryRun(signal: Signal, chain: OptionQuote[], spot: number, broker: DeltaBroker) {
  const res = buildSpread(signal, chain, spot, {
    minRR: config.MIN_RR,
    maxStrikeSteps: config.MAX_STRIKE_STEPS,
    maxBidAskPct: config.MAX_BID_ASK_PCT,
    minOi: config.MIN_OI,
  });
  const label = signal === 'BUY' ? 'Bull Call Spread (BUY signal)' : 'Bear Put Spread (SELL signal)';
  if (!res.ok) {
    warn(`${label}: no trade — ${res.reason}`);
    for (const t of res.tried) info(`short ${t.shortStrike}: ${t.rejected ?? `debit ${t.debit?.toFixed(2)} R:R 1:${t.rr?.toFixed(2)}`}`);
    return;
  }
  const s = res.candidate;
  const product = await broker.getProduct(s.long.symbol).catch(() => null);
  const cv = product?.contractValue ?? 1;
  const lv = riskLevels(s.debit, s.width, config.TP_PCT, config.SL_PCT);
  const usd = (v: number) => `$${(v * cv * config.CONTRACTS).toFixed(2)}`;
  ok(`${label} (spot ${spot})`);
  info(`BUY  ${s.long.symbol.padEnd(22)} bid ${s.long.bid}  ask ${s.long.ask}`);
  info(`SELL ${s.short.symbol.padEnd(22)} bid ${s.short.bid}  ask ${s.short.ask}`);
  info(
    `debit ${s.debit.toFixed(2)}  width ${s.width}  → max loss ${usd(lv.maxLoss)}, max profit ${usd(lv.maxProfit)}, ` +
      `R:R 1:${lv.rr.toFixed(2)}, TP at spread ${lv.tpValue.toFixed(2)}`,
  );
}

main().catch((err) => {
  console.error(c.red(`\nUnexpected error: ${(err as Error).stack ?? err}`));
  process.exit(1);
});
