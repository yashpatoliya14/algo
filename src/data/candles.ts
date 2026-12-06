import type { IBroker } from '../broker/IBroker.js';
import type { Candle } from '../types.js';
import { isCandleClosed, timeframeMs } from '../utils/time.js';

/** Fetch the last `count` CLOSED candles (the still-forming candle is dropped). */
export async function fetchClosedCandles(
  broker: IBroker,
  symbol: string,
  timeframe: string,
  count: number,
  nowMs = Date.now(),
): Promise<Candle[]> {
  const tfMs = timeframeMs(timeframe);
  const endSec = Math.floor(nowMs / 1000);
  const startSec = endSec - Math.ceil(((count + 2) * tfMs) / 1000);
  const candles = await broker.getCandles(symbol, timeframe, startSec, endSec);
  return candles.filter((c) => isCandleClosed(c.time, tfMs, nowMs)).slice(-count);
}
