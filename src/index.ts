/** npm start — 4H Supertrend: future + short ATM daily option (covered call / put), stop at the payoff break-even ± buffer. */
import path from 'node:path';
import { config } from './config/index.js';
import { createBroker } from './broker/factory.js';
import { DeltaApiError } from './broker/delta/DeltaClient.js';
import { CoveredPositionManager, EMPTY_SUPERTREND_STATE, type SupertrendState } from './engine/CoveredPositionManager.js';
import { OrderExecutor } from './engine/OrderExecutor.js';
import { startReport } from './engine/reports.js';
import { SupertrendScheduler } from './engine/SupertrendScheduler.js';
import { TelegramControl } from './engine/telegramControl.js';
import { JsonStore } from './store/state.js';
import { logger } from './utils/logger.js';
import { Notifier } from './utils/notifier.js';

/** A rejected API key / IP does not fix itself by restarting: wait and retry instead of crash-looping. */
const AUTH_RETRY_MS = 5 * 60_000;

let scheduler: SupertrendScheduler | undefined;
let pm: CoveredPositionManager | undefined;
let stopping = false;

async function shutdown(sig: string) {
  if (stopping) return;
  stopping = true;
  logger.warn(`${sig} received — bot stopping (open positions are kept${pm?.position ? '; the Delta stop stays on' : ''}).`);
  notify.stopListening();
  if (scheduler) await Promise.race([scheduler.stop(), new Promise((r) => setTimeout(r, 25_000))]);
  pm?.save();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

async function main() {
  const broker = createBroker(config);
  logger.info(
    `Starting Supertrend(${config.ST_ATR_PERIOD},${config.ST_FACTOR}) ${config.ST_TIMEFRAME} bot | ` +
      `mode ${config.MODE.toUpperCase()} | ${config.ST_CONTRACTS} lot(s) ${config.ST_FUTURE_SYMBOL} + short ${config.UNDERLYING} ` +
      `option ${config.ST_STRIKE_STEPS === 0 ? 'ATM' : `${config.ST_STRIKE_STEPS} strike(s) OTM`}, nearest expiry | ` +
      `stop at break-even ± ${config.ST_STOP_BUFFER_POINTS} pts${config.ST_EXCHANGE_STOP ? `, Delta stop ${config.ST_EXCHANGE_STOP_BUFFER_PCT * 100}% beyond` : ''}`,
  );

  const store = new JsonStore<SupertrendState>(path.resolve(config.ST_STATE_FILE), EMPTY_SUPERTREND_STATE);
  const executor = new OrderExecutor(
    broker,
    { orderType: config.ORDER_TYPE, slippagePct: config.ORDER_SLIPPAGE_PCT, retries: config.ORDER_RETRIES },
    notify,
  );
  pm = new CoveredPositionManager(broker, executor, store, config, notify);
  // Owner-only Telegram controls: Start / Stop / Lots / Status (TELEGRAM_ADMIN_ID).
  new TelegramControl(notify, pm, config, () => scheduler, path.resolve('.env')).attach();
  if (pm.position) {
    logger.info(`Restored open ${pm.position.direction}: ${pm.position.future.symbol} + ${pm.position.option?.symbol ?? 'no option'}`);
  }

  // Startup checks against the account. A rejected key or IP → alert and retry, never trade blind.
  let check: 'ok' | 'halted' | 'skipped' = 'skipped';
  for (;;) {
    try {
      // A stop that fired on Delta while the bot was down: close the option and record the trade first.
      await pm.syncExchangeStop();
      if (config.RECONCILE_ON_START) check = await pm.reconcile();
      break;
    } catch (err) {
      if (!(err instanceof DeltaApiError) || (err.status !== 401 && err.status !== 403)) throw err;
      await notify.error(
        `Delta rejected the API key: ${err.code ?? err.status}. NOT trading.\n` +
          `Fix DELTA_API_KEY / DELTA_API_SECRET (or the IP whitelist) in .env, then run: pm2 restart supertrend-bot\n` +
          `Retrying every 5 minutes.`,
      );
      await new Promise((r) => setTimeout(r, AUTH_RETRY_MS));
      if (stopping) return;
    }
  }

  // LOTS in .env changed since the position was opened → resize it, once, now (not while running).
  if (check !== 'halted') {
    await pm.syncLots().catch((err) => notify.error(`Resize to LOTS=${config.ST_CONTRACTS} failed: ${(err as Error).message}`));
  }

  await notify.report(
    startReport(config, pm.position, check, pm.state.paused),
    `Supertrend bot started (${config.MODE}), startup check: ${check}${pm.state.paused ? ', strategy STOPPED from Telegram' : ''}`,
  );
  scheduler = new SupertrendScheduler(broker, pm, config, notify);
  await scheduler.start();
}

const notify = new Notifier(config.TELEGRAM_BOT_TOKEN, config.TELEGRAM_CHAT_ID, '[Supertrend]', {
  subscribersFile: path.resolve(config.TG_SUBSCRIBERS_FILE),
  openSubscribe: config.TG_OPEN_SUBSCRIBE,
  adminIds: config.telegramAdminIds,
});
// Read /start and /stop sent to the bot (anyone who presses Start gets the updates) and the owner's controls.
notify.listen();

main().catch(async (err) => {
  logger.fatal(err instanceof Error ? err.message : err);
  await notify.error(`Bot CRASHED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
