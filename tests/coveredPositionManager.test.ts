import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { IBroker } from '../src/broker/IBroker.js';
import { PaperBroker } from '../src/broker/PaperBroker.js';
import type { Config } from '../src/config/index.js';
import {
  CoveredPositionManager,
  EMPTY_SUPERTREND_STATE,
  type SupertrendState,
} from '../src/engine/CoveredPositionManager.js';
import { OrderExecutor } from '../src/engine/OrderExecutor.js';
import type { SupertrendScheduler } from '../src/engine/SupertrendScheduler.js';
import { AssetControl, setEnvValue, TelegramControl } from '../src/engine/telegramControl.js';
import { JsonStore } from '../src/store/state.js';
import type { OptionQuote, Quote } from '../src/types.js';
import { Notifier } from '../src/utils/notifier.js';

const CV = 0.001;
const HOUR = 3_600_000;

/** Fake Delta market: a spot price you can move and a daily option chain priced off it. */
class FakeMarket implements IBroker {
  readonly name = 'fake';
  spot = 50_000;
  expiry = new Date(Date.now() + 20 * HOUR);
  premium = 600;

  private chain(): OptionQuote[] {
    const out: OptionQuote[] = [];
    for (let k = 49_000; k <= 51_000; k += 200) {
      for (const type of ['CALL', 'PUT'] as const) {
        const intrinsic = Math.max(type === 'CALL' ? this.spot - k : k - this.spot, 0);
        const mid = intrinsic + Math.max(this.premium - Math.abs(this.spot - k) / 2, 5);
        out.push({
          symbol: `${type[0]}-BTC-${k}-${this.expiry.getTime()}`,
          productId: k + (type === 'CALL' ? 1 : 2),
          type,
          strike: k,
          expiry: this.expiry,
          bid: mid - 1,
          ask: mid + 1,
          mark: mid,
          oi: 10,
        });
      }
    }
    return out;
  }
  async getCandles() {
    return [];
  }
  async getSpotPrice() {
    return this.spot;
  }
  async getOptionChain() {
    return this.chain();
  }
  async getQuotes(symbols: string[]) {
    const all = this.chain();
    return Object.fromEntries(symbols.map((s) => [s, all.find((o) => o.symbol === s)!]));
  }
  async getTicker(symbol: string): Promise<Quote> {
    if (symbol === 'BTCUSD') return { symbol, productId: 27, bid: this.spot - 0.5, ask: this.spot + 0.5, mark: this.spot };
    const o = this.chain().find((x) => x.symbol === symbol);
    if (!o) throw new Error(`unknown ${symbol}`);
    return o;
  }
  async getProduct(symbol: string) {
    return { id: symbol === 'BTCUSD' ? 27 : 1, symbol, tickSize: 0.5, contractValue: CV };
  }
  async placeOrder(): Promise<never> {
    throw new Error('orders go through PaperBroker');
  }
  placeStopOrder = this.placeOrder;
  editStopOrder = this.placeOrder;
  cancelOrder = this.placeOrder;
  getOrder = this.placeOrder;
  getOpenStopOrders = this.placeOrder;
  async getPositions() {
    return [];
  }
  async getBalances() {
    return [];
  }
}

describe('CoveredPositionManager (paper fills on a fake market)', () => {
  let market: FakeMarket;
  let paper: PaperBroker;
  let pm: CoveredPositionManager;
  let cfg: Config;

  beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
    market = new FakeMarket();
    paper = new PaperBroker(market, path.join(dir, 'book.json'), 10_000);
    // Only the fields the manager reads (vitest sets MODE=test, so the real config can't load here).
    cfg = {
      UNDERLYING: 'BTC',
      ST_FUTURE_SYMBOL: 'BTCUSD',
      ST_CONTRACTS: 2,
      ST_STRIKE_STEPS: 1,
      ST_ROLL: true,
      ST_ROLL_SAME_STRIKE: true,
      ST_ROLL_MINUTES: 10,
      ST_MIN_MINUTES_TO_EXPIRY: 60,
      MAX_BID_ASK_PCT: 0.25,
      MIN_OI: 0,
      ST_STATE_FILE: path.join(dir, 'state.json'),
      ST_EXCHANGE_STOP: true,
      ST_EXCHANGE_STOP_BUFFER_PCT: 0.002,
      ST_EXCHANGE_STOP_TRIGGER: 'mark_price',
      TG_MAX_LOTS: 20,
      BT_CONTRACT_VALUE: CV,
      MODE: 'paper',
      ASSET: 'BTC',
      badge: 'BTC',
      lotsEnvKey: 'LOTS_BTC',
    } as unknown as Config;
    const exec = new OrderExecutor(paper, { orderType: 'limit_ioc', slippagePct: 0.03, retries: 1 });
    const store = new JsonStore<SupertrendState>(path.join(dir, 'state.json'), EMPTY_SUPERTREND_STATE);
    pm = new CoveredPositionManager(paper, exec, store, cfg, new Notifier('', ''));
    envFile = path.join(dir, '.env');
  });
  let envFile: string;

  it('BUY: long future + short call one strike OTM; stop at entry − premium', async () => {
    await pm.onSignal('BUY', 0);
    const pos = pm.position!;
    expect(pos.direction).toBe('LONG');
    expect(pos.future).toMatchObject({ side: 'BUY', size: 2, entryPrice: 50_000.5 });
    expect(pos.option).toMatchObject({ type: 'CALL', side: 'SELL', size: 2, strike: 50_200 });
    expect(pos.stopLevel).toBeCloseTo(50_000.5 - pos.option!.entryPrice);
    const held = Object.fromEntries((await paper.getPositions()).map((p) => [p.symbol, p.size]));
    expect(held).toEqual({ BTCUSD: 2, [pos.option!.symbol]: -2 });
  });

  it('price at the break-even → STOP_LOSS closes both legs, P&L ≈ 0 minus the spread paid', async () => {
    await pm.onSignal('BUY', 0);
    const stop = pm.position!.stopLevel!;
    market.spot = stop + 50;
    expect(await pm.checkExits()).toBeNull();
    market.spot = stop - 1;
    expect(await pm.checkExits()).toBe('STOP_LOSS');
    expect(pm.position).toBeNull();
    expect(await paper.getPositions()).toEqual([]);
    expect(pm.state.trades[0]!.reason).toBe('STOP_LOSS');
  });

  it('opposite flip closes the LONG and opens a SHORT with a short put above-entry stop', async () => {
    await pm.onSignal('BUY', 0);
    await pm.onSignal('SELL', 1);
    const pos = pm.position!;
    expect(pm.state.trades[0]!.reason).toBe('REVERSAL');
    expect(pos.direction).toBe('SHORT');
    expect(pos.option).toMatchObject({ type: 'PUT', strike: 49_800 });
    expect(pos.stopLevel).toBeCloseTo(pos.future.entryPrice + pos.option!.entryPrice);
    expect(Object.fromEntries((await paper.getPositions()).map((p) => [p.symbol, p.size]))).toEqual({
      BTCUSD: -2,
      [pos.option!.symbol]: -2,
    });
  });

  it('hourly status line: prices, both stops and open P&L', async () => {
    expect(await pm.statusLine()).toBe('Position: flat');
    await pm.onSignal('BUY', 0);
    const line = await pm.statusLine();
    expect(line).toContain('Position: LONG | BTCUSD BUY 50000.5 now 50000.0');
    expect(line).toContain(`stop ${pm.position!.stopLevel!.toFixed(1)}, Delta stop ${pm.position!.exchangeStop}`);
    expect(line).toMatch(/open P&L -?\$\d+\.\d{2}$/);
  });

  it('start-up entry opens in the current trend when flat', async () => {
    expect(await pm.enterCurrentTrend('DOWN', Date.now() / 1000 - 3 * 3600)).toBe(true);
    expect(pm.position!.direction).toBe('SHORT');
    expect(pm.position!.option!.type).toBe('PUT');
  });

  it('start-up entry does nothing when a position is already open', async () => {
    await pm.onSignal('BUY', 0);
    const id = pm.position!.id;
    expect(await pm.enterCurrentTrend('DOWN', 0)).toBe(false);
    expect(pm.position!.id).toBe(id);
  });

  it('start-up entry skips a trend that was already traded and stopped out', async () => {
    const trendStart = Date.now() / 1000 - 3600;
    await pm.onSignal('BUY', trendStart);
    market.spot = pm.position!.stopLevel! - 1;
    expect(await pm.checkExits()).toBe('STOP_LOSS');
    expect(await pm.enterCurrentTrend('UP', trendStart)).toBe(false);
    expect(pm.position).toBeNull();
    // a trend that began after that trade → enters again
    expect(await pm.enterCurrentTrend('UP', Date.now() / 1000 + 1)).toBe(true);
  });

  it('same-direction signal does nothing', async () => {
    await pm.onSignal('BUY', 0);
    const id = pm.position!.id;
    await pm.onSignal('BUY', 1);
    expect(pm.position!.id).toBe(id);
  });

  it('before expiry: buys the option back, sells the next expiry and moves the stop', async () => {
    await pm.onSignal('BUY', 0);
    const first = pm.position!.option!;
    const nearExpiry = Date.parse(first.expiry) - 5 * 60_000;
    market.expiry = new Date(Date.now() + 44 * HOUR); // next day's options are now listed
    // The fake lists one expiry at a time: quote the old (decayed) option separately for the buy-back.
    const realGetTicker = market.getTicker.bind(market);
    market.getTicker = async (s: string) =>
      s === first.symbol ? { symbol: s, productId: first.productId, bid: 1, ask: 3, mark: 2 } : realGetTicker(s);
    expect(await pm.checkExits(nearExpiry)).toBe('ROLL');
    const pos = pm.position!;
    expect(pos.rolls).toBe(1);
    expect(pos.option!.symbol).not.toBe(first.symbol);
    expect(pos.realizedUsd).toBeGreaterThan(0); // sold high, bought back cheap
    expect(pos.stopLevel!).toBeLessThan(pos.future.entryPrice - pos.option!.entryPrice); // booked premium lowers it
    // The exchange stop followed the new break-even (same order, edited).
    expect(pos.exchangeStop).toBe(Math.floor((pos.stopLevel! * 0.998) / 0.5) * 0.5);
    expect((await paper.getOrder(pos.stopOrderId!)).state).toBe('pending');
  });

  describe('roll at the same strike', () => {
    /** Next day's chain is listed; the expiring option is quoted separately for the buy-back. */
    function nextDay(first: { symbol: string; productId: number }) {
      market.expiry = new Date(Date.now() + 44 * HOUR);
      const realGetTicker = market.getTicker.bind(market);
      market.getTicker = async (s: string) =>
        s === first.symbol ? { symbol: s, productId: first.productId, bid: 1, ask: 3, mark: 2 } : realGetTicker(s);
    }

    it('keeps the strike even after the price moved (now OTM), same lots as the future', async () => {
      await pm.onSignal('BUY', 0);
      const first = pm.position!.option!;
      expect(first.strike).toBe(50_200);
      nextDay(first);
      market.spot = 49_700; // ATM is now 49_600/49_800: 50_200 is OTM
      expect(await pm.checkExits(Date.parse(first.expiry) - 5 * 60_000)).toBe('ROLL');
      const o = pm.position!.option!;
      expect(o.symbol).not.toBe(first.symbol);
      expect(o).toMatchObject({ type: 'CALL', strike: 50_200, size: 2 });
      expect(pm.position!.rollStrike).toBe(50_200);
    });

    it('falls back to ATM ± ST_STRIKE_STEPS when that strike is not listed', async () => {
      await pm.onSignal('BUY', 0);
      const first = pm.position!.option!;
      nextDay(first);
      const realChain = market.getOptionChain.bind(market);
      market.getOptionChain = async () => (await realChain()).filter((q) => q.strike !== 50_200);
      market.spot = 49_700;
      expect(await pm.checkExits(Date.parse(first.expiry) - 5 * 60_000)).toBe('ROLL');
      expect(pm.position!.option).toMatchObject({ strike: 49_800, size: 2 }); // ATM 49_600 → one step OTM
    });

    it('a position saved without rollStrike rolls into its current option strike', async () => {
      await pm.onSignal('BUY', 0);
      delete pm.position!.rollStrike;
      const first = pm.position!.option!;
      nextDay(first);
      market.spot = 50_600;
      await pm.checkExits(Date.parse(first.expiry) - 5 * 60_000);
      expect(pm.position!.option!.strike).toBe(50_200); // ITM now, still the same strike
    });
  });

  describe('LOTS changed in .env, then a restart', () => {
    it('more lots: adds future first, then the same option; average entry, new break-even, exchange stop resized', async () => {
      await pm.onSignal('BUY', 0);
      const before = structuredClone(pm.position!);
      market.spot = 50_100;
      cfg.ST_CONTRACTS = 5; // LOTS edited in .env, then a restart
      expect(await pm.syncLots()).toBe(true);
      const pos = pm.position!;
      expect(pos.future.size).toBe(5);
      expect(pos.future.entryPrice).toBeCloseTo((50_000.5 * 2 + 50_100.5 * 3) / 5);
      expect(pos.option).toMatchObject({ symbol: before.option!.symbol, size: 5 });
      expect(pos.premiumUsd).toBeGreaterThan(before.premiumUsd);
      expect(pos.stopOrderId).toBe(before.stopOrderId); // same order, edited
      expect(pos.exchangeStop).toBe(Math.floor((pos.stopLevel! * 0.998) / 0.5) * 0.5);
      const held = Object.fromEntries((await paper.getPositions()).map((p) => [p.symbol, p.size]));
      expect(held).toEqual({ BTCUSD: 5, [pos.option!.symbol]: -5 });
      expect(await pm.syncLots()).toBe(false); // already at LOTS: nothing to do
    });

    it('fewer lots: buys back option first, then reduces the future and books its P&L', async () => {
      await pm.onSignal('BUY', 0);
      cfg.ST_CONTRACTS = 1; // LOTS edited in .env, then a restart
      market.spot = 50_300;
      expect(await pm.syncLots()).toBe(true);
      const pos = pm.position!;
      expect(pos.future).toMatchObject({ size: 1, entryPrice: 50_000.5 });
      expect(pos.option!.size).toBe(1);
      const held = Object.fromEntries((await paper.getPositions()).map((p) => [p.symbol, p.size]));
      expect(held).toEqual({ BTCUSD: 1, [pos.option!.symbol]: -1 });
      // future sold @ 50_299.5 (+299 × 0.001) minus the option bought back above its sale price
      expect(pos.realizedUsd).toBeLessThan(0.299);
    });

    it('the running monitor never resizes (only the startup check does)', async () => {
      await pm.onSignal('BUY', 0);
      cfg.ST_CONTRACTS = 5;
      expect(await pm.checkExits()).toBeNull();
      expect(pm.position!.future.size).toBe(2);
    });

    it('a new position opens with the current LOTS', async () => {
      cfg.ST_CONTRACTS = 3; // LOTS edited in .env, then a restart
      await pm.onSignal('SELL', 0);
      expect(pm.position!.future.size).toBe(3);
      expect(pm.position!.option!.size).toBe(3);
    });
  });

  describe('exchange stop on the future', () => {
    it('is placed on open: reduce-only, opposite side, break-even − 0.2%, rounded down to the tick', async () => {
      await pm.onSignal('BUY', 0);
      const pos = pm.position!;
      expect(pos.stopOrderId).toMatch(/^paper-stop-/);
      expect(pos.exchangeStop).toBe(Math.floor((pos.stopLevel! * 0.998) / 0.5) * 0.5);
      expect((await paper.getOrder(pos.stopOrderId!)).state).toBe('pending');
    });

    it('SHORT: stop above the break-even, rounded up', async () => {
      await pm.onSignal('SELL', 0);
      const pos = pm.position!;
      expect(pos.exchangeStop).toBe(Math.ceil((pos.stopLevel! * 1.002) / 0.5) * 0.5);
    });

    it('fires on the exchange while the bot is away: bot then buys back the option, never closes the future twice', async () => {
      await pm.onSignal('BUY', 0);
      const pos = pm.position!;
      market.spot = pos.exchangeStop! - 100; // gapped straight through both stops between two checks
      expect(await pm.checkExits()).toBe('EXCHANGE_STOP');
      expect(pm.position).toBeNull();
      expect(await paper.getPositions()).toEqual([]); // future closed once by the stop, option bought back
      const t = pm.state.trades[0]!;
      expect(t.reason).toBe('EXCHANGE_STOP');
      expect(t.futureExit).toBeCloseTo(pos.exchangeStop! - 100.5); // stop filled at the bid
    });

    it('bot hits the break-even first: cancels the exchange stop, then closes normally', async () => {
      await pm.onSignal('BUY', 0);
      const pos = pm.position!;
      const stopId = pos.stopOrderId!;
      market.spot = pos.stopLevel! - 1; // past the break-even, not yet the exchange stop
      expect(await pm.checkExits()).toBe('STOP_LOSS');
      expect((await paper.getOrder(stopId)).state).toBe('cancelled');
      expect(await paper.getPositions()).toEqual([]);
    });

    it('reversal cancels the old stop and places a new one for the new side', async () => {
      await pm.onSignal('BUY', 0);
      const oldStop = pm.position!.stopOrderId!;
      await pm.onSignal('SELL', 1);
      expect((await paper.getOrder(oldStop)).state).toBe('cancelled');
      const pos = pm.position!;
      expect(pos.stopOrderId).not.toBe(oldStop);
      expect(pos.exchangeStop!).toBeGreaterThan(pos.future.entryPrice);
    });

    it('a stop cancelled by hand on the exchange is placed again', async () => {
      await pm.onSignal('BUY', 0);
      const first = pm.position!.stopOrderId!;
      await paper.cancelOrder(27, first);
      await pm.checkExits();
      expect(pm.position!.stopOrderId).not.toBe(first);
      expect((await paper.getOrder(pm.position!.stopOrderId!)).state).toBe('pending');
    });

    const pendingStops = () => paper.getOpenStopOrders(27);

    it('STOP_LOSS close leaves no stop order on the exchange', async () => {
      await pm.onSignal('BUY', 0);
      expect(await pendingStops()).toHaveLength(1);
      market.spot = pm.position!.stopLevel! - 1;
      expect(await pm.checkExits()).toBe('STOP_LOSS');
      expect(await pendingStops()).toEqual([]);
    });

    it('reversal leaves exactly one stop: the new position\'s', async () => {
      await pm.onSignal('BUY', 0);
      await pm.onSignal('SELL', 1);
      const stops = await pendingStops();
      expect(stops).toHaveLength(1);
      expect(stops[0]!.orderId).toBe(pm.position!.stopOrderId);
      expect(stops[0]!.side).toBe('BUY'); // protects the short future
    });

    it('closing with the exchange stop already gone (fired) still leaves nothing behind', async () => {
      await pm.onSignal('SELL', 0);
      market.spot = pm.position!.exchangeStop! + 10;
      await pm.syncExchangeStop();
      expect(pm.position).toBeNull();
      expect(await pendingStops()).toEqual([]);
      expect(await paper.getPositions()).toEqual([]);
    });

    it('startup: leftover bot stops (crash, wiped state) are cancelled, the open position\'s own stop is kept', async () => {
      await pm.onSignal('BUY', 0);
      const own = pm.position!.stopOrderId!;
      const orphan = await paper.placeStopOrder({
        symbol: 'BTCUSD', productId: 27, side: 'SELL', size: 2, stopPrice: 40_000, trigger: 'mark_price', clientOrderId: 'st-stop-1',
      });
      expect(await pm.reconcile()).toBe('ok');
      const left = (await pendingStops()).map((o) => o.orderId);
      expect(left).toEqual([own]);
      expect((await paper.getOrder(orphan.orderId)).state).toBe('cancelled');
    });

    it('flat with a leftover stop: startup cancels it', async () => {
      await paper.placeStopOrder({
        symbol: 'BTCUSD', productId: 27, side: 'SELL', size: 1, stopPrice: 40_000, trigger: 'mark_price', clientOrderId: 'st-stop-2',
      });
      expect(await pm.reconcile()).toBe('ok');
      expect(await pendingStops()).toEqual([]);
    });
  });

  it('ST_STOP_BUFFER_POINTS = 100: stop 100 below the break-even (long), 100 above (short)', async () => {
    (cfg as { ST_STOP_BUFFER_POINTS: number }).ST_STOP_BUFFER_POINTS = 100;
    await pm.onSignal('BUY', 0);
    const long = pm.position!;
    expect(long.stopLevel).toBeCloseTo(long.future.entryPrice - long.option!.entryPrice - 100);
    await pm.onSignal('SELL', 1);
    const short = pm.position!;
    expect(short.stopLevel).toBeCloseTo(short.future.entryPrice + short.option!.entryPrice + 100);
  });

  describe('Telegram controls (owner)', () => {
    let trend: 'UP' | 'DOWN' = 'UP';
    const scheduler = {
      exclusive: <T>(fn: () => Promise<T>) => fn(),
      currentTrend: async () => ({ trend, since: Math.floor(Date.now() / 1000) - 3600 }),
    } as unknown as SupertrendScheduler;
    const control = () => new AssetControl({ cfg, notify: new Notifier('', ''), pm, scheduler: () => scheduler }, envFile);

    it('Stop closes the open position, removes the Delta stop and blocks new trades, even on a flip', async () => {
      await pm.onSignal('BUY', 0);
      await control().stop();
      expect(pm.position).toBeNull();
      expect(pm.state.paused).toBe(true);
      expect(pm.state.trades.at(-1)!.reason).toBe('MANUAL');
      expect(await paper.getPositions()).toEqual([]);
      expect(await paper.getOpenStopOrders(27)).toEqual([]);
      await pm.onSignal('SELL', 1);
      expect(pm.position).toBeNull();
    });

    it('Start opens at once in the current Supertrend direction, even if this trend was already traded', async () => {
      await pm.onSignal('BUY', 0);
      await control().stop();
      trend = 'DOWN';
      await control().start();
      expect(pm.state.paused).toBe(false);
      expect(pm.position!.direction).toBe('SHORT');
      expect(pm.position!.option!.type).toBe('PUT');
      trend = 'UP';
      await control().stop();
      await control().start(); // the UP trend was traded already: Start still enters
      expect(pm.position!.direction).toBe('LONG');
    });

    it('the stop survives a restart (saved in the state)', async () => {
      await control().stop();
      const again = new JsonStore<SupertrendState>(cfg.ST_STATE_FILE, EMPTY_SUPERTREND_STATE).load();
      expect(again.paused).toBe(true);
    });

    it('Lots: saved to LOTS_BTC in .env and the open position resized now', async () => {
      fs.writeFileSync(envFile, '# lots\nLOTS_BTC=2\nTELEGRAM_CHAT_ID=1\n');
      await pm.onSignal('BUY', 0);
      await control().applyLots(3);
      expect(fs.readFileSync(envFile, 'utf8')).toBe('# lots\nLOTS_BTC=3\nTELEGRAM_CHAT_ID=1\n');
      expect(pm.position!.future.size).toBe(3);
      expect(pm.position!.option!.size).toBe(3);
      expect(await control().applyLots(21)).toContain('1 to 20');
      expect(await control().applyLots(0)).toContain('1 to 20');
      expect(pm.position!.future.size).toBe(3);
    });
  });
});

describe('setEnvValue', () => {
  it('replaces the line, or appends it, and keeps the rest', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'env-')), '.env');
    setEnvValue(f, 'LOTS', '4');
    expect(fs.readFileSync(f, 'utf8')).toBe('LOTS=4\n');
    fs.writeFileSync(f, 'A=1\nLOTS=4   # note\nB=2');
    setEnvValue(f, 'LOTS', '5');
    expect(fs.readFileSync(f, 'utf8')).toBe('A=1\nLOTS=5\nB=2');
  });
});
