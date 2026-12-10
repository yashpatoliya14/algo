import type { IBroker } from '../broker/IBroker.js';
import type { Config } from '../config/index.js';
import { fetchClosedCandles } from '../data/candles.js';
import { detectEmaCross, detectFlip, entrySignal } from '../strategy/supertrendSignal.js';
import { logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import type { Notifier } from '../utils/notifier.js';
import { fmtTime, nextCandleClose, timeframeMs } from '../utils/time.js';
import type { CoveredPositionManager } from './CoveredPositionManager.js';
import { statusReport, tradeTotals, type MarketInfo } from './reports.js';

/**
 * Two loops sharing one mutex (never two trades at once):
 *  1. Candle job – just after each ST_ENTRY_TIMEFRAME (15m) candle closes: EMA(9/15) crossover in the
 *                  direction of the ST_TIMEFRAME (1h) Supertrend → onSignal
 *  2. Monitor    – every ST_POLL_SEC while a position is open: break-even stop, take-profit, option roll
 */
export class SupertrendScheduler {
  private readonly lock = new Mutex();
  private candleTimer?: NodeJS.Timeout;
  private monitorTimer?: NodeJS.Timeout;
  private stopped = false;
  private readonly tfMs: number;

  constructor(
    private readonly broker: IBroker,
    private readonly pm: CoveredPositionManager,
    private readonly cfg: Config,
    private readonly notify: Notifier,
  ) {
    this.tfMs = timeframeMs(cfg.ST_ENTRY_TIMEFRAME);
  }

  async start(): Promise<void> {
    await this.runCandleJob(true);
    this.scheduleNextCandle();
    this.monitorTimer = setInterval(() => void this.runMonitor(), this.cfg.ST_POLL_SEC * 1000);
  }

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

  /** `startup` = first run after the bot starts (no status report: the start message covers it). */
  async runCandleJob(startup = false): Promise<void> {
    await this.lock
      .run(async () => {
        const c = this.cfg;
        const [entry, trendCandles] = await Promise.all([
          fetchClosedCandles(this.broker, c.ST_FUTURE_SYMBOL, c.ST_ENTRY_TIMEFRAME, c.ST_ENTRY_WARMUP_CANDLES),
          fetchClosedCandles(this.broker, c.ST_FUTURE_SYMBOL, c.ST_TIMEFRAME, c.ST_WARMUP_CANDLES),
        ]);
        if (trendCandles.length < c.ST_ATR_PERIOD * 3 || entry.length < c.ST_EMA_SLOW + 2) {
          await this.notify.warn(
            `Only ${trendCandles.length} ${c.ST_TIMEFRAME} / ${entry.length} ${c.ST_ENTRY_TIMEFRAME} closed candles — need more history.`,
          );
          return;
        }
        const last = entry.at(-1)!;
        // The Supertrend of the last CLOSED trend candle: at a 15m close it is the 1h candle that closed at or before it.
        const st = detectFlip(trendCandles, c.ST_ATR_PERIOD, c.ST_FACTOR);
        const x = detectEmaCross(entry, c.ST_EMA_FAST, c.ST_EMA_SLOW);
        const signal = entrySignal(x.cross, st.trend);
        const market: MarketInfo = { price: last.close, line: st.line, trend: st.trend, emaFast: x.fast, emaSlow: x.slow };
        logger.info(
          `[${c.ST_ENTRY_TIMEFRAME} candle ${fmtTime(last.time * 1000)}] ${c.ST_FUTURE_SYMBOL} close ${last.close} | ` +
            `Supertrend(${c.ST_ATR_PERIOD},${c.ST_FACTOR}) ${c.ST_TIMEFRAME} ${st.line.toFixed(1)} ${st.trend ?? '-'} | ` +
            `EMA${c.ST_EMA_FAST} ${x.fast.toFixed(1)} / EMA${c.ST_EMA_SLOW} ${x.slow.toFixed(1)} cross ${x.cross ?? 'none'} | ` +
            `signal ${signal ?? 'none'}`,
        );
        const isNewCandle = this.pm.state.lastProcessedCandle !== last.time;
        if (isNewCandle) {
          if (signal) {
            const why =
              `EMA ${c.ST_EMA_FAST}/${c.ST_EMA_SLOW} cross ${x.cross} (${c.ST_ENTRY_TIMEFRAME}) + ` +
              `Supertrend ${st.trend} (${c.ST_TIMEFRAME})`;
            logger.info(`Signal ${signal}: ${why} @ ${last.close}`);
            await this.pm.onSignal(signal, last.time, why);
          } else if (x.cross) {
            logger.info(`EMA cross ${x.cross} ignored: Supertrend ${c.ST_TIMEFRAME} is ${st.trend ?? 'unknown'}.`);
          }
          this.pm.state.lastProcessedCandle = last.time;
        }
        this.pm.save();

        // Status report every TG_STATUS_EVERY_HOURS (on the UTC hour boundary; not at startup — the start message covers it).
        const everyH = c.TG_STATUS_EVERY_HOURS;
        const closeMs = last.time * 1000 + this.tfMs;
        const onHour = closeMs % 3_600_000 === 0;
        if (isNewCandle && !startup && everyH > 0 && onHour && (closeMs / 3_600_000) % everyH === 0) {
          await this.sendStatus(market);
        }
      })
      .catch((err) => this.notify.error(`Candle job error: ${(err as Error).message}`));
  }

  async sendStatus(market: MarketInfo): Promise<void> {
    const snap = await this.pm.snapshot().catch(() => null);
    const html = statusReport(this.cfg, market, snap, tradeTotals(this.pm.state.trades), this.pm.halted);
    await this.notify.report(html, `Status report sent | ${await this.pm.statusLine().catch(() => 'position n/a')}`);
  }

  private async runMonitor(): Promise<void> {
    if (!this.pm.position) return;
    await this.lock
      .run(async () => {
        await this.pm.checkExits();
      })
      .catch((err) => this.notify.error(`Monitor error: ${(err as Error).message}`));
  }
}
