/** npm run start:supertrend — 1H Supertrend: future + short 0DTE option, stop at the payoff break-even. */
import path from 'node:path';
import { config } from './config/index.js';
import { createBroker } from './broker/factory.js';
import { CoveredPositionManager, EMPTY_SUPERTREND_STATE, type SupertrendState } from './engine/CoveredPositionManager.js';
import { OrderExecutor } from './engine/OrderExecutor.js';
import { SupertrendScheduler } from './engine/SupertrendScheduler.js';
import { JsonStore } from './store/state.js';
import { logger } from './utils/logger.js';
import { Notifier } from './utils/notifier.js';

async function main() {
  const broker = createBroker(config, config.ST_STATE_FILE);

  await notify.info(
    `Starting Supertrend(${config.ST_ATR_PERIOD},${config.ST_FACTOR}) ${config.ST_TIMEFRAME} bot | ` +
      `mode ${config.MODE.toUpperCase()} | ${config.ST_CONTRACTS}x ${config.ST_FUTURE_SYMBOL} + short ${config.UNDERLYING} ` +
      `option ${config.ST_STRIKE_STEPS === 0 ? 'ATM' : `${config.ST_STRIKE_STEPS} strike(s) OTM`}, nearest expiry | ` +
      `stop at break-even${config.ST_EXCHANGE_STOP ? `, Delta stop ${config.ST_EXCHANGE_STOP_BUFFER_PCT * 100}% beyond` : ''}`,
  );
  if (config.MODE === 'live') await notify.warn('LIVE MODE — real orders will be placed.');

  const store = new JsonStore<SupertrendState>(path.resolve(config.ST_STATE_FILE), EMPTY_SUPERTREND_STATE);
  const executor = new OrderExecutor(broker, {
    orderType: config.ORDER_TYPE,
    slippagePct: config.ORDER_SLIPPAGE_PCT,
    retries: config.ORDER_RETRIES,
  }, notify);
  const pm = new CoveredPositionManager(broker, executor, store, config, notify);
  if (pm.position) {
    await notify.info(`Restored open ${pm.position.direction}: ${pm.position.future.symbol} + ${pm.position.option?.symbol ?? 'no option'}`);
  }
  // A stop that fired on Delta while the bot was down: close the option and record the trade first.
  await pm.syncExchangeStop();
  if (config.RECONCILE_ON_START) await pm.reconcile();

  const scheduler = new SupertrendScheduler(broker, pm, config, notify);
  await scheduler.start();
  await notify.info(`Supertrend bot started (${config.MODE}).`);

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    await notify.warn(`${sig} received — bot stopping (open positions are kept${pm.position ? '; the Delta stop stays on' : ''}).`);
    await Promise.race([scheduler.stop(), new Promise((r) => setTimeout(r, 25_000))]);
    pm.save();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const notify = new Notifier(config.TELEGRAM_BOT_TOKEN, config.TELEGRAM_CHAT_ID, '[Supertrend]');

main().catch(async (err) => {
  logger.fatal(err instanceof Error ? err.message : err);
  await notify.error(`Bot CRASHED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
