/**
 * npm start — 4H Supertrend: future + short ATM daily option (covered call / put), stop at the payoff
 * break-even ± buffer. Runs on every asset switched on in .env (TRADE_BTC / TRADE_XAUT), each on its own:
 * own broker, position, stop, lots, state file and scheduler. One Telegram bot and panel for all.
 */
import path from 'node:path';
import { baseConfig, enabledConfigs, type Config } from './config/index.js';
import { createBroker } from './broker/factory.js';
import { DeltaApiError } from './broker/delta/DeltaClient.js';
import { CoveredPositionManager, EMPTY_SUPERTREND_STATE, type SupertrendState } from './engine/CoveredPositionManager.js';
import { OrderExecutor } from './engine/OrderExecutor.js';
import { startReport } from './engine/reports.js';
import { SupertrendScheduler } from './engine/SupertrendScheduler.js';
import { AssetControl, TelegramControl } from './engine/telegramControl.js';
import { JsonStore } from './store/state.js';
import { logger } from './utils/logger.js';
import { Notifier } from './utils/notifier.js';
import type { IBroker } from './broker/IBroker.js';

/** A rejected API key / IP does not fix itself by restarting: wait and retry instead of crash-looping. */
const AUTH_RETRY_MS = 5 * 60_000;

interface Engine {
  cfg: Config;
  notify: Notifier;
  broker: IBroker;
  pm: CoveredPositionManager;
  scheduler?: SupertrendScheduler;
}

const engines: Engine[] = [];
let stopping = false;

async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  const open = engines.filter((e) => e.pm.position).map((e) => e.cfg.ASSET);
  logger.warn(`${sig} received — bot stopping (open positions are kept${open.length ? `; the Delta stop stays on for ${open.join(', ')}` : ''}).`);
  notify.stopListening();
  await Promise.race([
    Promise.all(engines.map((e) => e.scheduler?.stop())),
    new Promise((r) => setTimeout(r, 25_000)),
  ]);
  for (const e of engines) e.pm.save();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

function describe(cfg: Config): string {
  return (
    `${cfg.ASSET}: ${cfg.ST_CONTRACTS} lot(s) ${cfg.ST_FUTURE_SYMBOL} + short ${cfg.UNDERLYING} option ` +
    `${cfg.ST_STRIKE_STEPS === 0 ? 'ATM' : `${cfg.ST_STRIKE_STEPS} strike(s) OTM`} (expiry ${cfg.EXPIRY_TIME_UTC} UTC) | ` +
    `stop at break-even ± ${cfg.ST_STOP_BUFFER_POINTS} pts${cfg.ST_EXCHANGE_STOP ? `, Delta stop ${cfg.ST_EXCHANGE_STOP_BUFFER_PCT * 100}% beyond` : ''}`
  );
}

/** Startup checks of one asset against the account. A rejected key or IP → alert and retry, never trade blind. */
async function startupCheck(e: Engine): Promise<'ok' | 'halted' | 'skipped'> {
  for (;;) {
    try {
      // A stop that fired on Delta while the bot was down: close the option and record the trade first.
      await e.pm.syncExchangeStop();
      return e.cfg.RECONCILE_ON_START ? await e.pm.reconcile() : 'skipped';
    } catch (err) {
      if (!(err instanceof DeltaApiError) || (err.status !== 401 && err.status !== 403)) throw err;
      await e.notify.error(
        `Delta rejected the API key: ${err.code ?? err.status}. NOT trading.\n` +
          `Fix DELTA_API_KEY / DELTA_API_SECRET (or the IP whitelist) in .env, then run: pm2 restart supertrend-bot\n` +
          `Retrying every 5 minutes.`,
      );
      await new Promise((r) => setTimeout(r, AUTH_RETRY_MS));
      if (stopping) return 'skipped';
    }
  }
}

async function main() {
  logger.info(
    `Starting Supertrend(${baseConfig.ST_ATR_PERIOD},${baseConfig.ST_FACTOR}) ${baseConfig.ST_TIMEFRAME} bot | ` +
      `mode ${baseConfig.MODE.toUpperCase()} | assets: ${enabledConfigs.map((c) => c.ASSET).join(', ') || 'none'}`,
  );
  if (!enabledConfigs.length) {
    await notify.error('No asset is switched on: set TRADE_BTC=true and/or TRADE_XAUT=true in .env, then restart. NOT trading.');
    return; // stay up (Telegram still answers) instead of crash-looping under pm2
  }

  for (const cfg of enabledConfigs) {
    logger.info(describe(cfg));
    const scoped = notify.scoped(cfg.ASSET, cfg.badge);
    const broker = createBroker(cfg);
    const store = new JsonStore<SupertrendState>(path.resolve(cfg.ST_STATE_FILE), EMPTY_SUPERTREND_STATE);
    const executor = new OrderExecutor(
      broker,
      { orderType: cfg.ORDER_TYPE, slippagePct: cfg.ORDER_SLIPPAGE_PCT, retries: cfg.ORDER_RETRIES },
      scoped,
    );
    const pm = new CoveredPositionManager(broker, executor, store, cfg, scoped);
    if (pm.position) {
      logger.info(`[${cfg.ASSET}] Restored open ${pm.position.direction}: ${pm.position.future.symbol} + ${pm.position.option?.symbol ?? 'no option'}`);
    }
    engines.push({ cfg, notify: scoped, broker, pm });
  }

  // Owner-only Telegram controls: Start / Stop / Lots per asset, Status (TELEGRAM_ADMIN_ID).
  const envFile = path.resolve('.env');
  new TelegramControl(
    notify,
    engines.map((e) => new AssetControl({ cfg: e.cfg, notify: e.notify, pm: e.pm, scheduler: () => e.scheduler }, envFile)),
    baseConfig.MODE,
  ).attach();

  for (const e of engines) {
    if (stopping) return;
    const check = await startupCheck(e);
    // LOTS_<ASSET> in .env changed since the position was opened → resize it, once, now (not while running).
    if (check !== 'halted') {
      await e.pm
        .syncLots()
        .catch((err) => e.notify.error(`Resize to ${e.cfg.lotsEnvKey}=${e.cfg.ST_CONTRACTS} failed: ${(err as Error).message}`));
    }
    await e.notify.report(
      startReport(e.cfg, e.pm.position, check, e.pm.state.paused),
      `Supertrend bot started (${e.cfg.MODE}), startup check: ${check}${e.pm.state.paused ? ', strategy STOPPED from Telegram' : ''}`,
    );
    const scheduler = new SupertrendScheduler(e.broker, e.pm, e.cfg, e.notify);
    e.scheduler = scheduler;
    await scheduler.start();
  }
}

const notify = new Notifier(baseConfig.TELEGRAM_BOT_TOKEN, baseConfig.TELEGRAM_CHAT_ID, '[Supertrend]', {
  subscribersFile: path.resolve(baseConfig.TG_SUBSCRIBERS_FILE),
  openSubscribe: baseConfig.TG_OPEN_SUBSCRIBE,
  adminIds: baseConfig.telegramAdminIds,
});
// Read /start and /stop sent to the bot (anyone who presses Start gets the updates) and the owner's controls.
notify.listen();

main().catch(async (err) => {
  logger.fatal(err instanceof Error ? err.message : err);
  await notify.error(`Bot CRASHED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
