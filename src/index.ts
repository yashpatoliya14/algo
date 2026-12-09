import path from 'node:path';
import { config } from './config/index.js';
import { createBroker } from './broker/factory.js';
import { OrderExecutor } from './engine/OrderExecutor.js';
import { PositionManager } from './engine/PositionManager.js';
import { Scheduler } from './engine/Scheduler.js';
import { StateStore } from './store/state.js';
import { logger } from './utils/logger.js';
import { Notifier } from './utils/notifier.js';

async function main() {
  const notify = new Notifier(config.TELEGRAM_BOT_TOKEN, config.TELEGRAM_CHAT_ID);
  const broker = createBroker(config);

  logger.info(
    `Starting EMA ${config.EMA_FAST}/${config.EMA_SLOW} spread bot | mode=${config.MODE.toUpperCase()} ` +
      `broker=${broker.name} (${config.deltaBaseUrl}) | ${config.UNDERLYING} options, signal on ${config.CANDLE_SYMBOL} ${config.TIMEFRAME}`,
  );
  if (config.MODE === 'live') logger.warn('LIVE MODE — real orders will be placed.');

  const store = new StateStore(path.resolve(config.STATE_FILE));
  const executor = new OrderExecutor(broker, {
    orderType: config.ORDER_TYPE,
    slippagePct: config.ORDER_SLIPPAGE_PCT,
    retries: config.ORDER_RETRIES,
  }, notify);
  const pm = new PositionManager(broker, executor, store, config, notify);

  if (pm.position) {
    logger.info(`Restored open ${pm.position.type} ${pm.position.longLeg.symbol} / ${pm.position.shortLeg.symbol}`);
  }
  if (config.RECONCILE_ON_START) await pm.reconcile();

  const scheduler = new Scheduler(broker, pm, config, notify);
  await scheduler.start();
  await notify.info(`Bot started (${config.MODE}).`);

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${sig} received — finishing in-flight work, then stopping (open positions are kept).`);
    // Never exit halfway through a two-leg order: wait for the running job (max 25s; pm2 kill_timeout is 30s).
    await Promise.race([scheduler.stop(), new Promise((r) => setTimeout(r, 25_000))]);
    pm.save();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal(err instanceof Error ? err.message : err);
  process.exit(1);
});
