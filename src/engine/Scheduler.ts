import type { IBroker } from '../broker/IBroker.js';
import type { Config } from '../config/index.js';
import { fetchClosedCandles } from '../data/candles.js';
import { detectCross } from '../strategy/signal.js';
import { logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import type { Notifier } from '../utils/notifier.js';
import { fmtTime, nextCandleClose, timeframeMs } from '../utils/time.js';
import type { PositionManager } from './PositionManager.js';

/**
 * Two loops:
 *  1. Candle job   – runs just after every 4H candle closes → EMA crossover → onSignal
 *  2. Exit monitor – every TP_POLL_SEC while a spread is open → 70% TP / SL / expiry
 * Both share one mutex so they never trade at the same time.
 */
export class Scheduler {
  private readonly lock = new Mutex();
  private candleTimer?: NodeJS.Timeout;
  private monitorTimer?: NodeJS.Timeout;
  private stopped = false;
  private readonly tfMs: number;

  constructor(
    private readonly broker: IBroker,
    private readonly pm: PositionManager,
    private readonly cfg: Config,
    private readonly notify: Notifier,
  ) {
    this.tfMs = timeframeMs(cfg.TIMEFRAME);
  }

  async start(): Promise<void> {
    await this.runCandleJob();
    this.scheduleNextCandle();
    this.monitorTimer = setInterval(() => void this.runMonitor(), this.cfg.TP_POLL_SEC * 1000);
  }

  /** Stops the timers, then waits for any job already running (e.g. placing a leg) to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.candleTimer);
    clearInterval(this.monitorTimer);
    await this.lock.run(async () => {});
  }

  private scheduleNextCandle(): void {
    if (this.stopped) return;
    const runAt = nextCandleClose(Date.now(), this.tfMs) + this.cfg.CANDLE_CLOSE_DELAY_SEC * 1000;
    logger.info(`Next candle check at ${fmtTime(runAt)}`);
    this.candleTimer = setTimeout(async () => {
      await this.runCandleJob();
      this.scheduleNextCandle();
    }, runAt - Date.now());
  }

  async runCandleJob(): Promise<void> {
    await this.lock
      .run(async () => {
        const candles = await fetchClosedCandles(
          this.broker,
          this.cfg.CANDLE_SYMBOL,
          this.cfg.TIMEFRAME,
          this.cfg.WARMUP_CANDLES,
        );
        if (candles.length < this.cfg.EMA_SLOW + 2) {
          logger.warn(`Only ${candles.length} closed candles — need more history for EMA warm-up.`);
          return;
        }
        const last = candles[candles.length - 1]!;
        const x = detectCross(
          candles.map((c) => c.close),
          this.cfg.EMA_FAST,
          this.cfg.EMA_SLOW,
        );
        logger.info(
          `[${this.cfg.TIMEFRAME} ${fmtTime(last.time * 1000)}] close ${last.close} | ` +
            `EMA${this.cfg.EMA_FAST} ${x.fastNow.toFixed(2)} EMA${this.cfg.EMA_SLOW} ${x.slowNow.toFixed(2)} | ` +
            `trend ${x.trend ?? '-'} | signal ${x.signal ?? 'none'}`,
        );

        if (this.pm.state.lastProcessedCandle === last.time) {
          logger.debug('Candle already processed.');
          return;
        }

        if (x.signal) {
          await this.notify.info(`EMA crossover ${x.signal} on ${this.cfg.CANDLE_SYMBOL} @ ${last.close}`);
          await this.pm.onSignal(x.signal, last.time);
        }
        this.pm.state.lastProcessedCandle = last.time;
        this.pm.save();
      })
      .catch((err) => this.notify.error(`Candle job error: ${(err as Error).message}`));
  }

  private async runMonitor(): Promise<void> {
    if (!this.pm.position) return;
    await this.lock
      .run(async () => {
        const reason = await this.pm.checkExits();
        if (reason === 'EXPIRY' && this.cfg.ROLL_ON_EXPIRY && this.pm.state.lastSignal) {
          logger.info(`ROLL_ON_EXPIRY: re-opening ${this.pm.state.lastSignal} on next expiry.`);
          await this.pm.openSpread(this.pm.state.lastSignal, this.pm.state.lastProcessedCandle ?? 0);
        }
      })
      .catch((err) => this.notify.error(`Exit monitor error: ${(err as Error).message}`));
  }
}
