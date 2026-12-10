import { describe, expect, it, vi } from 'vitest';
import type { IBroker } from '../src/broker/IBroker.js';
import type { Config } from '../src/config/index.js';
import type { CoveredPositionManager } from '../src/engine/CoveredPositionManager.js';
import { SupertrendScheduler } from '../src/engine/SupertrendScheduler.js';
import { detectEmaCross } from '../src/strategy/supertrendSignal.js';
import type { Candle } from '../src/types.js';
import { Notifier } from '../src/utils/notifier.js';

const M15 = 900_000;
const H = 3_600_000;
const cfg = {
  ST_FUTURE_SYMBOL: 'BTCUSD',
  ST_TIMEFRAME: '1h',
  ST_ENTRY_TIMEFRAME: '15m',
  ST_ATR_PERIOD: 10,
  ST_FACTOR: 3,
  ST_WARMUP_CANDLES: 200,
  ST_EMA_FAST: 9,
  ST_EMA_SLOW: 15,
  ST_ENTRY_WARMUP_CANDLES: 200,
  ST_POLL_SEC: 10,
  CANDLE_CLOSE_DELAY_SEC: 15,
  TG_STATUS_EVERY_HOURS: 0,
} as unknown as Config;

/** Closed candles ending at the last boundary before now, oldest first. */
function series(closes: number[], tfMs: number): Candle[] {
  const lastOpen = Math.floor(Date.now() / tfMs) * tfMs - tfMs;
  return closes.map((close, i) => ({
    time: (lastOpen - (closes.length - 1 - i) * tfMs) / 1000,
    open: close,
    high: close + 5,
    low: close - 5,
    close,
    volume: 1,
  }));
}

/** 15m closes that turn around, cut so EMA 9 crosses EMA 15 on the LAST candle (direction `dir`). */
function crossOnLast(dir: 'UP' | 'DOWN'): Candle[] {
  const s = dir === 'UP' ? 1 : -1; // UP: fall then rise; DOWN: rise then fall
  const turn = 50_000 - s * 1_500;
  const closes = [
    ...Array.from({ length: 150 }, (_, i) => 50_000 - s * i * 10),
    ...Array.from({ length: 40 }, (_, i) => turn + s * i * 30),
  ];
  for (let n = 152; n <= closes.length; n++) {
    const c = series(closes.slice(0, n), M15);
    if (detectEmaCross(c, 9, 15).cross === dir) return c;
  }
  throw new Error('no cross');
}

function setup(entry: Candle[], trendDir: 'UP' | 'DOWN') {
  const hourly = series(Array.from({ length: 200 }, (_, i) => 50_000 + (trendDir === 'UP' ? 1 : -1) * i * 40), H);
  const broker = { getCandles: async (_s: string, res: string) => (res === '15m' ? entry : hourly) } as unknown as IBroker;
  const onSignal = vi.fn(async (_signal: string, _candleTime: number, _why: string) => {});
  const pm = { state: { lastProcessedCandle: null }, onSignal, save: () => {}, position: null } as unknown as CoveredPositionManager;
  return { sched: new SupertrendScheduler(broker, pm, cfg, new Notifier('', '')), onSignal, pm };
}

describe('SupertrendScheduler candle job (15m EMA cross + 1h Supertrend)', () => {
  it('EMA cross UP with the 1h Supertrend UP → BUY, once per candle', async () => {
    const entry = crossOnLast('UP');
    const { sched, onSignal } = setup(entry, 'UP');
    await sched.runCandleJob();
    expect(onSignal).toHaveBeenCalledTimes(1);
    expect(onSignal.mock.calls[0]).toEqual(['BUY', entry.at(-1)!.time, expect.stringContaining('EMA 9/15 cross UP (15m)')]);
    await sched.runCandleJob(); // same candle again: nothing
    expect(onSignal).toHaveBeenCalledTimes(1);
  });

  it('EMA cross DOWN with the 1h Supertrend DOWN → SELL', async () => {
    const { sched, onSignal } = setup(crossOnLast('DOWN'), 'DOWN');
    await sched.runCandleJob();
    expect(onSignal.mock.calls[0]![0]).toBe('SELL');
  });

  it('EMA cross against the 1h Supertrend → no trade', async () => {
    const { sched, onSignal, pm } = setup(crossOnLast('UP'), 'DOWN');
    await sched.runCandleJob();
    expect(onSignal).not.toHaveBeenCalled();
    expect(pm.state.lastProcessedCandle).not.toBeNull();
  });
});
