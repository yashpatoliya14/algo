import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IBroker } from '../broker/IBroker.js';
import type { Config } from '../config/index.js';
import type { JsonStore } from '../store/state.js';
import { coveringContracts, optionTypeFor, pickShortOption } from '../strategy/coveredBuilder.js';
import { breakEvenStop, type PayoffLeg } from '../strategy/payoff.js';
import type {
  CoveredDirection,
  CoveredPosition,
  CoveredTrade,
  ExitReason,
  OrderStatus,
  ShortOptionLeg,
  Side,
  Signal,
} from '../types.js';
import { logger } from '../utils/logger.js';
import type { Notifier } from '../utils/notifier.js';
import { fmtTime } from '../utils/time.js';
import type { LegSpec, OrderExecutor } from './OrderExecutor.js';
import { closedReport, openedReport, tradeTotals, type PositionSnapshot } from './reports.js';

const KILL_SWITCH_FILE = 'KILL_SWITCH';
/** After a failed roll, how long to wait before trying to sell an option again. */
const RESELL_RETRY_MS = 5 * 60_000;
/** After a failed exchange-stop placement, how long to wait before trying again. */
const STOP_RETRY_MS = 60_000;

export interface SupertrendState {
  position: CoveredPosition | null;
  lastProcessedCandle: number | null;
  lastSignal: Signal | null;
  trades: CoveredTrade[];
}

export const EMPTY_SUPERTREND_STATE: SupertrendState = {
  position: null,
  lastProcessedCandle: null,
  lastSignal: null,
  trades: [],
};

const directionFor = (signal: Signal): CoveredDirection => (signal === 'BUY' ? 'LONG' : 'SHORT');
const signalFor = (d: CoveredDirection): Signal => (d === 'LONG' ? 'BUY' : 'SELL');
const usd = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;
const opposite = (side: Side): Side => (side === 'BUY' ? 'SELL' : 'BUY');

/**
 * Trigger price of the exchange stop: the break-even pushed `bufferPct` further away, so the bot
 * (which exits right at the break-even) normally acts first. Rounded to the tick, away from the price.
 */
export function exchangeStopPrice(pos: CoveredPosition, bufferPct: number, tick: number): number | null {
  if (pos.stopLevel === null) return null;
  if (pos.direction === 'LONG') return Math.floor((pos.stopLevel * (1 - bufferPct)) / tick) * tick;
  return Math.ceil((pos.stopLevel * (1 + bufferPct)) / tick) * tick;
}

/** Expiry payoff legs of an open position, quantities in units of the underlying. */
export function positionLegs(pos: CoveredPosition): PayoffLeg[] {
  const legs: PayoffLeg[] = [
    {
      kind: 'FUTURE',
      side: pos.future.side,
      price: pos.future.entryPrice,
      qty: pos.future.size * pos.future.contractValue,
    },
  ];
  const o = pos.option;
  if (o) legs.push({ kind: o.type, side: o.side, price: o.entryPrice, strike: o.strike, qty: o.size * o.contractValue });
  return legs;
}

/** Stop = break-even of the whole position (open legs + booked P&L) on the losing side of `price`. */
export function stopFor(pos: CoveredPosition, price: number): number | null {
  return breakEvenStop(positionLegs(pos), pos.realizedUsd, pos.direction, price);
}

/** True when `price` has reached the stop (a missing stop means there is no break-even left: exit). */
export function stopHit(pos: CoveredPosition, price: number): boolean {
  if (pos.stopLevel === null) return true;
  return pos.direction === 'LONG' ? price <= pos.stopLevel : price >= pos.stopLevel;
}

/**
 * Supertrend covered-option position:  FLAT ⇄ LONG (long future + short call) / SHORT (short future + short put)
 *  - opposite flip      → close everything, open the other side
 *  - price hits the break-even of the payoff → close everything (STOP_LOSS), stay flat until the next flip
 *  - option near expiry → buy it back, sell the next expiry's option (roll), move the stop to the new break-even
 */
export class CoveredPositionManager {
  state: SupertrendState;
  halted = false;
  private lastSellAttempt = 0;
  private lastStopAttempt = 0;

  constructor(
    private readonly broker: IBroker,
    private readonly executor: OrderExecutor,
    private readonly store: JsonStore<SupertrendState>,
    private readonly cfg: Config,
    private readonly notify: Notifier,
  ) {
    this.state = store.load();
  }

  get position(): CoveredPosition | null {
    return this.state.position;
  }

  save(): void {
    this.store.save(this.state);
  }

  // ───────────── signals ─────────────

  async onSignal(signal: Signal, candleTime: number): Promise<void> {
    this.state.lastSignal = signal;
    if (this.halted) {
      await this.notify.warn(`Signal ${signal} ignored: bot is HALTED (position mismatch). Fix and restart.`);
      return;
    }
    const pos = this.state.position;
    if (pos && pos.direction === directionFor(signal)) {
      await this.notify.info(`Signal ${signal} but a ${pos.direction} position is already open — nothing to do.`);
      return;
    }
    if (pos && !(await this.closePosition('REVERSAL'))) return;
    await this.open(signal, candleTime, `Supertrend flip ${signal === 'BUY' ? 'UP' : 'DOWN'}`);
  }

  /**
   * At startup, when flat: open in the CURRENT Supertrend direction instead of waiting for the next flip.
   * Skipped when a trade was already opened in this trend (e.g. it was stopped at break-even): after a stop
   * the bot stays flat until the next flip, also across restarts.
   */
  async enterCurrentTrend(trend: 'UP' | 'DOWN', sinceSec: number): Promise<boolean> {
    if (this.halted || this.state.position) return false;
    const signal: Signal = trend === 'UP' ? 'BUY' : 'SELL';
    const since = fmtTime(sinceSec * 1000);
    const traded = this.state.trades.find((t) => Date.parse(t.openedAt) >= sinceSec * 1000);
    if (traded) {
      await this.notify.info(
        `Supertrend ${trend} since ${since}, but a ${traded.direction} trade in this trend already closed ` +
          `(${traded.reason}) — waiting for the next flip.`,
      );
      return false;
    }
    await this.notify.info(`Start-up entry: Supertrend is ${trend} since ${since} → opening ${directionFor(signal)} now.`);
    this.state.lastSignal = signal;
    return this.open(signal, sinceSec, `Trend ${trend} at start-up`);
  }

  async open(signal: Signal, candleTime: number, why = `Supertrend ${signal}`): Promise<boolean> {
    if (fs.existsSync(KILL_SWITCH_FILE)) {
      await this.notify.warn(`KILL_SWITCH file present — not opening a ${signal} position.`);
      return false;
    }
    const direction = directionFor(signal);
    const [spot, chain, futProduct] = await Promise.all([
      this.broker.getSpotPrice(this.cfg.ST_FUTURE_SYMBOL),
      this.broker.getOptionChain(this.cfg.UNDERLYING),
      this.broker.getProduct(this.cfg.ST_FUTURE_SYMBOL),
    ]);
    const pick = pickShortOption(signal, chain, spot, Date.now(), this.pickParams());
    if (!pick.ok) {
      await this.notify.warn(`${signal}: trade skipped — ${pick.reason} (spot ${spot})`);
      return false;
    }
    const opt = pick.option;
    const optProduct = await this.broker.getProduct(opt.symbol);
    const futSize = this.cfg.ST_CONTRACTS;
    const optSize = coveringContracts(futSize, futProduct.contractValue, optProduct.contractValue);
    if (optSize < 1) {
      await this.notify.warn(`${signal}: ${futSize} future contract(s) are too small to cover one option — skipped.`);
      return false;
    }

    const futSpec: LegSpec = {
      symbol: this.cfg.ST_FUTURE_SYMBOL,
      productId: futProduct.id,
      side: direction === 'LONG' ? 'BUY' : 'SELL',
      size: futSize,
    };
    const optSpec: LegSpec = { symbol: opt.symbol, productId: opt.productId, side: 'SELL', size: optSize };
    await this.notify.info(
      `Opening ${direction}: ${futSpec.side} ${futSize}x ${futSpec.symbol} + SELL ${optSize}x ${opt.symbol} (spot ${spot})`,
    );

    let fills;
    try {
      // Future first: the short option is never left uncovered.
      fills = await this.executor.openPair(futSpec, optSpec);
    } catch (err) {
      await this.notify.error(`Failed to open ${direction}: ${(err as Error).message}`);
      return false;
    }
    const [futFill, optFill] = fills;
    const option: ShortOptionLeg = {
      ...optSpec,
      entryPrice: optFill.avgPrice,
      contractValue: optProduct.contractValue,
      type: opt.type,
      strike: opt.strike,
      expiry: opt.expiry.toISOString(),
    };
    const pos: CoveredPosition = {
      id: crypto.randomUUID(),
      direction,
      underlying: this.cfg.UNDERLYING,
      future: { ...futSpec, entryPrice: futFill.avgPrice, contractValue: futProduct.contractValue },
      option,
      realizedUsd: 0,
      premiumUsd: optFill.avgPrice * optSize * optProduct.contractValue,
      rolls: 0,
      stopLevel: null,
      stopOrderId: null,
      exchangeStop: null,
      openedAt: new Date().toISOString(),
      signalCandleTime: candleTime,
    };
    pos.stopLevel = stopFor(pos, futFill.avgPrice);
    this.state.position = pos;
    this.save();
    await this.placeExchangeStop(pos);

    await this.notify.report(
      openedReport(this.cfg, pos, why),
      `OPENED ${direction}: ${futSpec.side} ${futSize}x ${futSpec.symbol} @ ${futFill.avgPrice} + ` +
        `SELL ${optSize}x ${opt.symbol} @ ${optFill.avgPrice} (premium ${usd(pos.premiumUsd)}, exp ${fmtTime(opt.expiry)}) | ` +
        `SL at break-even ${pos.stopLevel?.toFixed(1) ?? 'none'}` +
        (pos.stopOrderId ? ` (exchange stop ${pos.exchangeStop})` : ''),
    );
    return true;
  }

  // ───────────── monitoring ─────────────

  /** Called every ST_POLL_SEC: stop at break-even first, then the option roll before expiry. */
  async checkExits(nowMs = Date.now()): Promise<ExitReason | 'ROLL' | null> {
    const pos = this.state.position;
    if (!pos || this.halted) return null;

    if (await this.syncExchangeStop()) return 'EXCHANGE_STOP';
    if (this.cfg.ST_EXCHANGE_STOP && !pos.stopOrderId && nowMs - this.lastStopAttempt >= STOP_RETRY_MS) {
      await this.placeExchangeStop(pos);
    }

    const price = await this.broker.getSpotPrice(this.cfg.ST_FUTURE_SYMBOL);
    logger.debug(`${pos.direction} price ${price} | stop ${pos.stopLevel?.toFixed(1) ?? 'none'}`);
    if (stopHit(pos, price)) {
      return (await this.closePosition('STOP_LOSS')) ? 'STOP_LOSS' : null;
    }
    if (pos.option && nowMs >= Date.parse(pos.option.expiry) - this.cfg.ST_ROLL_MINUTES * 60_000) {
      await this.rollOption(price);
      return 'ROLL';
    }
    // A roll that could not sell (no liquid strike, rejected order): keep trying, the future is uncovered.
    if (!pos.option && this.cfg.ST_ROLL && nowMs - this.lastSellAttempt >= RESELL_RETRY_MS) {
      const note = await this.sellNextOption(price);
      pos.stopLevel = stopFor(pos, price);
      this.save();
      await this.moveExchangeStop(pos);
      if (pos.option) await this.notify.info(`${note} | SL at break-even ${pos.stopLevel?.toFixed(1) ?? 'none'}`);
      return pos.option ? 'ROLL' : null;
    }
    return null;
  }

  /** Buys back the expiring option and (if ST_ROLL) sells the next expiry's option. */
  async rollOption(price: number): Promise<void> {
    const pos = this.state.position;
    if (!pos?.option) return;
    const old = pos.option;
    try {
      const fill = await this.executor.executeLeg({ ...old, side: 'BUY' });
      pos.realizedUsd += (old.entryPrice - fill.avgPrice) * old.size * old.contractValue;
      pos.option = null;
    } catch (err) {
      this.halted = true;
      this.save();
      await this.notify.error(`FAILED to buy back ${old.symbol} before expiry: ${(err as Error).message}. Bot HALTED.`);
      return;
    }

    const note = this.cfg.ST_ROLL ? await this.sellNextOption(price) : 'not rolled (ST_ROLL=false)';
    pos.stopLevel = stopFor(pos, price);
    this.save();
    await this.moveExchangeStop(pos);
    await this.notify.info(
      `${old.symbol} bought back (booked so far ${usd(pos.realizedUsd)}); ${note} | SL at break-even ${pos.stopLevel?.toFixed(1) ?? 'none'}`,
    );
  }

  /** Sells the nearest-expiry option that covers the open future. Returns a note for the alert. */
  private async sellNextOption(price: number): Promise<string> {
    const pos = this.state.position;
    if (!pos || pos.option) return 'nothing to sell';
    this.lastSellAttempt = Date.now();
    const signal = signalFor(pos.direction);
    const chain = await this.broker.getOptionChain(this.cfg.UNDERLYING);
    const pick = pickShortOption(signal, chain, price, Date.now(), this.pickParams());
    if (!pick.ok) return `roll skipped: ${pick.reason}`;
    const o = pick.option;
    try {
      const product = await this.broker.getProduct(o.symbol);
      const size = coveringContracts(pos.future.size, pos.future.contractValue, product.contractValue);
      const fill = await this.executor.executeLeg({ symbol: o.symbol, productId: o.productId, side: 'SELL', size });
      pos.option = {
        symbol: o.symbol,
        productId: o.productId,
        side: 'SELL',
        size,
        entryPrice: fill.avgPrice,
        contractValue: product.contractValue,
        type: optionTypeFor(signal),
        strike: o.strike,
        expiry: o.expiry.toISOString(),
      };
      pos.premiumUsd += fill.avgPrice * size * product.contractValue;
      pos.rolls++;
      return `sold ${o.symbol} @ ${fill.avgPrice}`;
    } catch (err) {
      return `roll failed: ${(err as Error).message}`;
    }
  }

  /** Buys back the short option first (removes the short-option risk), then closes the future. */
  async closePosition(reason: ExitReason): Promise<boolean> {
    const pos = this.state.position;
    if (!pos) return true;
    await this.notify.info(`Closing ${pos.direction} (${reason})…`);
    try {
      // 1. Take the exchange stop off first, so it can't fire while (or after) the bot closes the future.
      let futureExit: number | null = null;
      if (pos.stopOrderId) {
        const st = await this.cancelExchangeStop(pos);
        if (st?.state === 'closed') {
          futureExit = st.avgPrice;
          reason = 'EXCHANGE_STOP';
        } else {
          await this.notify.info(`Delta stop order ${pos.stopOrderId} (${pos.exchangeStop}) cancelled.`);
        }
        pos.stopOrderId = null;
        this.save();
      }
      if (pos.option) {
        const o = pos.option;
        const fill = await this.executor.executeLeg({ ...o, side: 'BUY' });
        pos.realizedUsd += (o.entryPrice - fill.avgPrice) * o.size * o.contractValue;
        pos.option = null;
        this.save();
      }
      const f = pos.future;
      if (futureExit === null) {
        // The stop may have fired without the bot seeing it: never close a future that is already flat.
        const held = (await this.broker.getPositions()).find((p) => p.symbol === f.symbol)?.size ?? 0;
        if (held === 0 && this.cfg.ST_EXCHANGE_STOP) {
          futureExit = pos.exchangeStop ?? (await this.broker.getTicker(f.symbol)).mark;
          await this.notify.warn(`${f.symbol} was already flat on the exchange; exit price taken as ${futureExit}.`);
        } else {
          futureExit = (await this.executor.executeLeg({ ...f, side: opposite(f.side), reduceOnly: true })).avgPrice;
        }
      }
      const sign = f.side === 'BUY' ? 1 : -1;
      const pnlUsd = pos.realizedUsd + sign * (futureExit - f.entryPrice) * f.size * f.contractValue;
      const trade: CoveredTrade = {
        id: pos.id,
        direction: pos.direction,
        openedAt: pos.openedAt,
        closedAt: new Date().toISOString(),
        reason,
        futureEntry: f.entryPrice,
        futureExit,
        stopLevel: pos.stopLevel,
        rolls: pos.rolls,
        premiumUsd: pos.premiumUsd,
        pnlUsd,
      };
      this.state.trades.push(trade);
      this.state.position = null;
      this.save();
      await this.notify.report(
        closedReport(this.cfg, trade, tradeTotals(this.state.trades)),
        `CLOSED ${pos.direction} (${reason}) | future ${f.entryPrice} → ${futureExit}, ` +
          `premium ${usd(pos.premiumUsd)}, ${pos.rolls} roll(s) | P&L ${usd(pnlUsd)}`,
      );
      return true;
    } catch (err) {
      this.halted = true;
      this.save();
      await this.notify.error(
        `FAILED to close ${pos.direction}: ${(err as Error).message}. Bot HALTED — check positions on Delta manually.`,
      );
      return false;
    }
  }

  /** Live prices and open P&L of the position (null when flat). */
  async snapshot(): Promise<PositionSnapshot | null> {
    const pos = this.state.position;
    if (!pos) return null;
    const f = pos.future;
    const fut = await this.broker.getTicker(f.symbol);
    const sign = f.side === 'BUY' ? 1 : -1;
    let openPnl = pos.realizedUsd + sign * (fut.mark - f.entryPrice) * f.size * f.contractValue;
    let optMid: number | null = null;
    if (pos.option) {
      const o = pos.option;
      const q = await this.broker.getTicker(o.symbol);
      optMid = q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : q.mark;
      openPnl += (o.entryPrice - optMid) * o.size * o.contractValue;
    }
    return { pos, futMark: fut.mark, optMid, openPnl };
  }

  /** One-line position report for the log. */
  async statusLine(): Promise<string> {
    const s = await this.snapshot();
    if (!s) return this.halted ? 'Position: none (bot HALTED)' : 'Position: flat';
    const { pos } = s;
    const f = pos.future;
    const opt = pos.option ? `${pos.option.symbol} sold ${pos.option.entryPrice} now ${s.optMid!.toFixed(1)}` : 'no option';
    return (
      `Position: ${pos.direction}${this.halted ? ' (HALTED)' : ''} | ${f.symbol} ${f.side} ${f.entryPrice} now ${s.futMark.toFixed(1)} | ` +
      `${opt} | stop ${pos.stopLevel?.toFixed(1) ?? 'none'}, Delta stop ${pos.exchangeStop ?? 'none'} | ` +
      `rolls ${pos.rolls}, premium ${usd(pos.premiumUsd)} | open P&L ${usd(s.openPnl)}`
    );
  }

  // ───────────── exchange stop (backstop for the future leg) ─────────────

  /**
   * Reads the exchange stop. If Delta has triggered it, the future is gone: buy back the option and
   * record the trade. Returns true when the position was closed this way. Also run at startup.
   */
  async syncExchangeStop(): Promise<boolean> {
    const pos = this.state.position;
    if (!pos?.stopOrderId) return false;
    const st = await this.broker.getOrder(pos.stopOrderId);
    if (st.state === 'closed') {
      await this.notify.warn(`Exchange stop ${pos.stopOrderId} on ${pos.future.symbol} fired @ ${st.avgPrice}. Closing the option.`);
      return this.closePosition('EXCHANGE_STOP');
    }
    if (st.state === 'cancelled') {
      await this.notify.warn(`Exchange stop ${pos.stopOrderId} was cancelled outside the bot; placing a new one.`);
      pos.stopOrderId = null;
      pos.exchangeStop = null;
      this.save();
      await this.placeExchangeStop(pos);
    }
    return false;
  }

  private async placeExchangeStop(pos: CoveredPosition): Promise<void> {
    if (!this.cfg.ST_EXCHANGE_STOP) return;
    this.lastStopAttempt = Date.now();
    const f = pos.future;
    const tick = (await this.broker.getProduct(f.symbol)).tickSize;
    const stopPrice = exchangeStopPrice(pos, this.cfg.ST_EXCHANGE_STOP_BUFFER_PCT, tick);
    if (stopPrice === null) return; // no break-even: the bot's own check closes the position
    try {
      const st = await this.broker.placeStopOrder({
        symbol: f.symbol,
        productId: f.productId,
        side: opposite(f.side),
        size: f.size,
        stopPrice,
        trigger: this.cfg.ST_EXCHANGE_STOP_TRIGGER,
        clientOrderId: `st-stop-${Date.now()}`,
      });
      pos.stopOrderId = st.orderId;
      pos.exchangeStop = stopPrice;
      this.save();
      await this.notify.info(
        `Exchange stop placed on Delta: ${opposite(f.side)} ${f.size}x ${f.symbol} if ${this.cfg.ST_EXCHANGE_STOP_TRIGGER} ` +
          `hits ${stopPrice} (order ${st.orderId})`,
      );
    } catch (err) {
      await this.notify.error(
        `Could not place the exchange stop on ${f.symbol}: ${(err as Error).message}. ` +
          `The bot still watches the break-even itself and retries every minute.`,
      );
    }
  }

  /** After the break-even moves (roll): edit the stop price; if editing fails, replace the order. */
  private async moveExchangeStop(pos: CoveredPosition): Promise<void> {
    if (!this.cfg.ST_EXCHANGE_STOP) return;
    if (!pos.stopOrderId) return this.placeExchangeStop(pos);
    const f = pos.future;
    const tick = (await this.broker.getProduct(f.symbol)).tickSize;
    const stopPrice = exchangeStopPrice(pos, this.cfg.ST_EXCHANGE_STOP_BUFFER_PCT, tick);
    if (stopPrice === null || stopPrice === pos.exchangeStop) return;
    try {
      await this.broker.editStopOrder(f.productId, pos.stopOrderId, f.size, stopPrice);
      const from = pos.exchangeStop;
      pos.exchangeStop = stopPrice;
      this.save();
      await this.notify.info(`Exchange stop moved: ${from} → ${stopPrice} (order ${pos.stopOrderId})`);
    } catch (err) {
      await this.notify.warn(`Editing the exchange stop failed (${(err as Error).message}); replacing it.`);
      const st = await this.cancelExchangeStop(pos);
      if (st?.state === 'closed') return; // it fired: the next monitor cycle closes the option
      pos.stopOrderId = null;
      pos.exchangeStop = null;
      this.save();
      await this.placeExchangeStop(pos);
    }
  }

  /** Cancels the stop. If the cancel fails, returns the order's real state (it may have filled). */
  private async cancelExchangeStop(pos: CoveredPosition): Promise<OrderStatus | null> {
    if (!pos.stopOrderId) return null;
    try {
      await this.broker.cancelOrder(pos.future.productId, pos.stopOrderId);
      return { orderId: pos.stopOrderId, state: 'cancelled', filledSize: 0, avgPrice: 0 };
    } catch (err) {
      const st = await this.broker.getOrder(pos.stopOrderId);
      if (st.state === 'closed' || st.state === 'cancelled') return st;
      throw err;
    }
  }

  // ───────────── startup safety ─────────────

  /** Compare saved state with the exchange: the future and this underlying's options. Mismatch → halt. */
  async reconcile(): Promise<'ok' | 'halted'> {
    const optRe = new RegExp(`^[CP]-${this.cfg.UNDERLYING}-`);
    const held = (await this.broker.getPositions()).filter(
      (p) => p.symbol === this.cfg.ST_FUTURE_SYMBOL || optRe.test(p.symbol),
    );
    const expected = new Map<string, number>();
    const pos = this.state.position;
    if (pos) {
      expected.set(pos.future.symbol, pos.future.side === 'BUY' ? pos.future.size : -pos.future.size);
      if (pos.option) expected.set(pos.option.symbol, -pos.option.size);
    }
    const actual = new Map(held.map((p) => [p.symbol, p.size]));
    const problems: string[] = [];
    for (const [sym, size] of expected) {
      if ((actual.get(sym) ?? 0) !== size) problems.push(`${sym}: expected ${size}, exchange has ${actual.get(sym) ?? 0}`);
    }
    for (const [sym, size] of actual) {
      if (!expected.has(sym)) problems.push(`${sym}: exchange has ${size}, bot state has none`);
    }
    if (problems.length) {
      this.halted = true;
      await this.notify.error(
        `Position mismatch — bot HALTED:\n  ${problems.join('\n  ')}\n` +
          `Fix positions on the exchange (or edit/delete ${this.cfg.ST_STATE_FILE}) and restart.`,
      );
      return 'halted';
    }
    await this.notify.info(`Startup check OK: exchange matches the bot (${pos ? `${pos.direction} open` : 'flat'}).`);
    return 'ok';
  }

  private pickParams() {
    return {
      strikeSteps: this.cfg.ST_STRIKE_STEPS,
      minMinutesToExpiry: this.cfg.ST_MIN_MINUTES_TO_EXPIRY,
      maxBidAskPct: this.cfg.MAX_BID_ASK_PCT,
      minOi: this.cfg.MIN_OI,
    };
  }
}
