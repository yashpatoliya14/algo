import type { IBroker } from '../broker/IBroker.js';
import type { Config } from '../config/index.js';
import { fetchClosedCandles } from '../data/candles.js';
import { currentTrend, detectFlip } from '../strategy/supertrendSignal.js';
import { logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import type { Notifier } from '../utils/notifier.js';
import { fmtTime, nextCandleClose, timeframeMs } from '../utils/time.js';
import type { CoveredPositionManager } from './CoveredPositionManager.js';
import { statusReport, tradeTotals } from './reports.js';

/**
 * Two loops sharing one mutex (never two trades at once):
 *  1. Candle job – just after each candle closes: Supertrend flip → onSignal
 *  2. Monitor    – every ST_POLL_SEC while a position is open: break-even stop, option roll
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
    this.tfMs = timeframeMs(cfg.ST_TIMEFRAME);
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

  /** `startup` = first run after the bot starts: may enter the current trend (ST_ENTER_ON_START). */
  async runCandleJob(startup = false): Promise<void> {
    await this.lock
      .run(async () => {
        const candles = await fetchClosedCandles(
          this.broker,
          this.cfg.ST_FUTURE_SYMBOL,
          this.cfg.ST_TIMEFRAME,
          this.cfg.ST_WARMUP_CANDLES,
        );
        if (candles.length < this.cfg.ST_ATR_PERIOD * 3) {
          await this.notify.warn(`Only ${candles.length} closed candles — need more history for the Supertrend.`);
          return;
        }
        const last = candles.at(-1)!;
        const f = detectFlip(candles, this.cfg.ST_ATR_PERIOD, this.cfg.ST_FACTOR);
        const candleLine =
          `[${this.cfg.ST_TIMEFRAME} candle ${fmtTime(last.time * 1000)}] ${this.cfg.ST_FUTURE_SYMBOL} close ${last.close} | ` +
          `Supertrend(${this.cfg.ST_ATR_PERIOD},${this.cfg.ST_FACTOR}) ${f.line.toFixed(1)} ${f.trend ?? '-'} | ` +
          `signal ${f.signal ?? 'none'}`;
        logger.info(candleLine);
        const isNewCandle = this.pm.state.lastProcessedCandle !== last.time;
        if (isNewCandle) {
          if (f.signal) {
            logger.info(`Supertrend flip ${f.signal} on ${this.cfg.ST_FUTURE_SYMBOL} @ ${last.close}`);
            await this.pm.onSignal(f.signal, last.time);
          }
          this.pm.state.lastProcessedCandle = last.time;
        }

        if (startup && this.cfg.ST_ENTER_ON_START && !this.pm.position && !this.pm.state.paused) {
          const t = currentTrend(candles, this.cfg.ST_ATR_PERIOD, this.cfg.ST_FACTOR);
          if (t.trend && t.since !== null) await this.pm.enterCurrentTrend(t.trend, t.since);
        }
        this.pm.save();

        // Status report every TG_STATUS_EVERY_HOURS (on the UTC hour boundary; not at startup — the start message covers it).
        const everyH = this.cfg.TG_STATUS_EVERY_HOURS;
        const closeHourUtc = Math.round((last.time * 1000 + this.tfMs) / 3_600_000);
        if (isNewCandle && !startup && everyH > 0 && closeHourUtc % everyH === 0) {
          await this.sendStatus({ price: last.close, line: f.line, trend: f.trend });
        }
      })
      .catch((err) => this.notify.error(`Candle job error: ${(err as Error).message}`));
  }

  /** Runs `fn` alone: never at the same time as the candle job, the monitor or another control action. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.lock.run(fn);
  }

  /** Current Supertrend direction and since when (closed candles). Call inside exclusive(). */
  async currentTrend(): Promise<{ trend: 'UP' | 'DOWN' | null; since: number | null }> {
    const candles = await fetchClosedCandles(this.broker, this.cfg.ST_FUTURE_SYMBOL, this.cfg.ST_TIMEFRAME, this.cfg.ST_WARMUP_CANDLES);
    return currentTrend(candles, this.cfg.ST_ATR_PERIOD, this.cfg.ST_FACTOR);
  }

  /** The status report as HTML (price, Supertrend, position, totals), e.g. for a reply to the owner. */
  async statusHtml(): Promise<string> {
    const candles = await fetchClosedCandles(this.broker, this.cfg.ST_FUTURE_SYMBOL, this.cfg.ST_TIMEFRAME, this.cfg.ST_WARMUP_CANDLES);
    const f = detectFlip(candles, this.cfg.ST_ATR_PERIOD, this.cfg.ST_FACTOR);
    const snap = await this.pm.snapshot().catch(() => null);
    return statusReport(
      this.cfg,
      { price: candles.at(-1)?.close ?? 0, line: f.line, trend: f.trend },
      snap,
      tradeTotals(this.pm.state.trades),
      this.pm.halted,
      this.pm.state.paused,
    );
  }

  async sendStatus(market: { price: number; line: number; trend: 'UP' | 'DOWN' | null }): Promise<void> {
    const snap = await this.pm.snapshot().catch(() => null);
    const html = statusReport(this.cfg, market, snap, tradeTotals(this.pm.state.trades), this.pm.halted, this.pm.state.paused);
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
