const TF_MS: Record<string, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '2h': 7_200_000,
  '4h': 14_400_000,
  '6h': 21_600_000,
  '1d': 86_400_000,
};

export function timeframeMs(tf: string): number {
  const ms = TF_MS[tf];
  if (!ms) throw new Error(`Unsupported timeframe: ${tf}`);
  return ms;
}

/** Next candle boundary (candles are aligned to UTC epoch, e.g. 00:00, 04:00, 08:00 … for 4h). */
export function nextCandleClose(nowMs: number, tfMs: number): number {
  return Math.floor(nowMs / tfMs) * tfMs + tfMs;
}

/** Only candles whose period has fully ended. */
export function isCandleClosed(candleOpenSec: number, tfMs: number, nowMs: number): boolean {
  return candleOpenSec * 1000 + tfMs <= nowMs;
}

/** Delta option symbols end with DDMMYY, e.g. C-BTC-95000-261226. */
export function parseDdMmYy(ddmmyy: string, timeUtc: string): Date {
  const dd = Number(ddmmyy.slice(0, 2));
  const mm = Number(ddmmyy.slice(2, 4));
  const yy = Number(ddmmyy.slice(4, 6));
  const [h, m] = timeUtc.split(':').map(Number);
  return new Date(Date.UTC(2000 + yy, mm - 1, dd, h ?? 0, m ?? 0));
}

export function fmtTime(d: Date | number): string {
  const date = typeof d === 'number' ? new Date(d) : d;
  return date.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
