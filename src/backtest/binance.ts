/**
 * Public Binance spot klines (no API key). Used by `npm run backtest:binance` for long histories
 * (Delta's public candle API only goes back so far). Downloads are cached in data/binance/.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Candle } from '../types.js';
import { timeframeMs } from '../utils/time.js';

const HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com'];
const LIMIT = 1000;

type Kline = [number, string, string, string, string, string, ...unknown[]];

export function parseKlines(rows: Kline[]): Candle[] {
  return rows.map((k) => ({
    time: Math.floor(k[0] / 1000),
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5]),
  }));
}

async function getPage(symbol: string, interval: string, startMs: number, endMs: number): Promise<Kline[]> {
  let lastErr: unknown;
  for (const host of HOSTS) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const url = `${host}/api/v3/klines?symbol=${symbol}&interval=${interval}&startTime=${startMs}&endTime=${endMs}&limit=${LIMIT}`;
        const res = await fetch(url);
        if (res.ok) return (await res.json()) as Kline[];
        lastErr = new Error(`${host}: HTTP ${res.status}`);
        if (res.status === 451 || res.status === 403) break; // region block: try the next host
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw new Error(`Binance download failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

/** Closed candles from startMs to now, read from / added to the cache file. */
export async function binanceCandles(symbol: string, interval: string, startMs: number): Promise<Candle[]> {
  const tfMs = timeframeMs(interval);
  const file = path.resolve('data', 'binance', `${symbol}-${interval}.json`);
  let cached: Candle[] = [];
  try {
    cached = JSON.parse(fs.readFileSync(file, 'utf8')) as Candle[];
  } catch {
    /* no cache yet */
  }
  // Use the cache only if it reaches back far enough; then fetch just what comes after it.
  if (!cached.length || cached[0]!.time * 1000 > startMs) cached = [];
  const now = Date.now();
  let from = cached.length ? cached.at(-1)!.time * 1000 + tfMs : startMs;
  const fresh: Candle[] = [];
  let pages = 0;
  while (from + tfMs <= now) {
    const rows = await getPage(symbol, interval, from, now);
    if (!rows.length) break;
    fresh.push(...parseKlines(rows));
    from = rows.at(-1)![0] + tfMs;
    if (++pages % 20 === 0) process.stdout.write(`  ${symbol} ${interval}: ${cached.length + fresh.length} candles…\n`);
  }
  const all = [...cached, ...fresh].filter((c) => c.time * 1000 + tfMs <= now); // closed candles only
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(all));
  return all.filter((c) => c.time * 1000 >= startMs);
}
