import fs from 'node:fs';
import crypto from 'node:crypto';
import type { IBroker } from '../broker/IBroker.js';
import type { Config } from '../config/index.js';
import type { BotState, StateStore } from '../store/state.js';
import { buildSpread, selectExpiry, spreadTypeFor } from '../strategy/spreadBuilder.js';
import { checkExit, riskLevels, spreadValue } from '../strategy/exitRules.js';
import type { ExitReason, Signal, SpreadPosition } from '../types.js';
import { logger } from '../utils/logger.js';
import type { Notifier } from '../utils/notifier.js';
import { fmtTime } from '../utils/time.js';
import type { LegSpec, OrderExecutor } from './OrderExecutor.js';

const KILL_SWITCH_FILE = 'KILL_SWITCH';

/**
 * Position state machine:  FLAT ⇄ BULL_CALL / BEAR_PUT
 *  - opposite signal → close current spread, open the new one
 *  - TP (70% of max profit) / SL / expiry → close, go FLAT
 */
export class PositionManager {
  state: BotState;
  /** Set when broker positions don't match the saved state; blocks all trading. */
  halted = false;

  constructor(
    private readonly broker: IBroker,
    private readonly executor: OrderExecutor,
    private readonly store: StateStore,
    private readonly cfg: Config,
    private readonly notify: Notifier,
  ) {
    this.state = store.load();
  }

  get position(): SpreadPosition | null {
    return this.state.position;
  }

  save(): void {
    this.store.save(this.state);
  }

  // ───────────── signal handling ─────────────

  async onSignal(signal: Signal, candleTime: number): Promise<void> {
    this.state.lastSignal = signal;
    if (this.halted) {
      await this.notify.warn(`Signal ${signal} ignored: bot is HALTED (position mismatch). Fix and restart.`);
      return;
    }
    const wanted = spreadTypeFor(signal);
    const pos = this.state.position;

    if (pos && pos.type === wanted) {
      logger.info(`Signal ${signal} but a ${pos.type} is already open — nothing to do.`);
      return;
    }
    if (pos) {
      const closed = await this.closePosition('REVERSAL');
      if (!closed) return; // don't open a new spread while the old one is still on
    }
    await this.openSpread(signal, candleTime);
  }

  async openSpread(signal: Signal, candleTime: number): Promise<boolean> {
    if (fs.existsSync(KILL_SWITCH_FILE)) {
      await this.notify.warn(`KILL_SWITCH file present — not opening a new ${signal} spread.`);
      return false;
    }

    const [spot, chain] = await Promise.all([
      this.broker.getSpotPrice(this.cfg.CANDLE_SYMBOL),
      this.broker.getOptionChain(this.cfg.UNDERLYING),
    ]);
    const expiry = selectExpiry(chain, Date.now(), this.cfg.EXPIRY_MIN_HOURS);
    if (!expiry) {
      await this.notify.warn(`No expiry with >= ${this.cfg.EXPIRY_MIN_HOURS}h left — skipping ${signal}.`);
      return false;
    }
    const expiryChain = chain.filter((q) => q.expiry.getTime() === expiry.getTime());
    const built = buildSpread(signal, expiryChain, spot, {
      minRR: this.cfg.MIN_RR,
      maxStrikeSteps: this.cfg.MAX_STRIKE_STEPS,
      maxBidAskPct: this.cfg.MAX_BID_ASK_PCT,
      minOi: this.cfg.MIN_OI,
    });
    logger.debug({ tried: built.tried }, 'strike search');
    if (!built.ok) {
      await this.notify.warn(`${signal}: trade skipped — ${built.reason} (spot ${spot}, expiry ${fmtTime(expiry)})`);
      return false;
    }

    const c = built.candidate;
    const size = this.cfg.CONTRACTS;
    logger.info(
      `${signal} → ${c.type} ${c.long.strike}/${c.short.strike} exp ${fmtTime(expiry)} | est. debit ${c.debit.toFixed(2)} ` +
        `width ${c.width} R:R 1:${c.rr.toFixed(2)}`,
    );

    const longSpec: LegSpec = { symbol: c.long.symbol, productId: c.long.productId, side: 'BUY', size };
    const shortSpec: LegSpec = { symbol: c.short.symbol, productId: c.short.productId, side: 'SELL', size };

    let fills;
    try {
      fills = await this.executor.openSpread(longSpec, shortSpec);
    } catch (err) {
      await this.notify.error(`Failed to open ${c.type}: ${(err as Error).message}`);
      return false;
    }

    const netDebit = fills.long.avgPrice - fills.short.avgPrice;
    const lv = riskLevels(netDebit, c.width, this.cfg.TP_PCT, this.cfg.SL_PCT);
    const product = await this.broker.getProduct(c.long.symbol);

    const position: SpreadPosition = {
      id: crypto.randomUUID(),
      type: c.type,
      underlying: this.cfg.UNDERLYING,
      expiry: expiry.toISOString(),
      longLeg: { ...longSpec, type: c.long.type, strike: c.long.strike, entryPrice: fills.long.avgPrice },
      shortLeg: { ...shortSpec, type: c.short.type, strike: c.short.strike, entryPrice: fills.short.avgPrice },
      netDebit,
      width: c.width,
      maxProfit: lv.maxProfit,
      maxLoss: lv.maxLoss,
      rr: lv.rr,
      tpValue: lv.tpValue,
      slValue: lv.slValue,
      size,
      contractValue: product.contractValue,
      openedAt: new Date().toISOString(),
      signalCandleTime: candleTime,
    };
    this.state.position = position;
    this.save();

    const usd = (v: number) => (v * size * product.contractValue).toFixed(2);
    if (lv.rr < this.cfg.MIN_RR) {
      logger.warn(`Filled R:R 1:${lv.rr.toFixed(2)} is below MIN_RR after slippage.`);
    }
    await this.notify.info(
      `OPENED ${c.type} ${c.long.symbol} / ${c.short.symbol} | debit ${netDebit.toFixed(2)} ` +
        `(max loss $${usd(lv.maxLoss)}, max profit $${usd(lv.maxProfit)}, R:R 1:${lv.rr.toFixed(2)}) | ` +
        `TP when spread ≥ ${lv.tpValue.toFixed(2)}`,
    );
    return true;
  }

  // ───────────── exit monitoring ─────────────

  /** Called every TP_POLL_SEC. Returns the exit reason if the position was closed. */
  async checkExits(): Promise<ExitReason | null> {
    const pos = this.state.position;
    if (!pos || this.halted) return null;

    const quotes = await this.broker.getQuotes([pos.longLeg.symbol, pos.shortLeg.symbol]);
    const value = spreadValue(quotes[pos.longLeg.symbol]!, quotes[pos.shortLeg.symbol]!, this.cfg.PRICE_SOURCE);
    const chk = checkExit(pos, value, Date.now(), this.cfg.EXPIRY_EXIT_MINUTES);
    logger.debug(
      `${pos.type} value ${value.toFixed(2)} (TP ${pos.tpValue.toFixed(2)}) → ${(chk.pctOfMaxProfit * 100).toFixed(1)}% of max profit`,
    );
    if (!chk.exit || !chk.reason) return null;

    const closed = await this.closePosition(chk.reason);
    return closed ? chk.reason : null;
  }

  async closePosition(reason: ExitReason): Promise<boolean> {
    const pos = this.state.position;
    if (!pos) return true;
    logger.info(`Closing ${pos.type} (${reason})…`);
    try {
      const fills = await this.executor.closeSpread(
        { symbol: pos.longLeg.symbol, productId: pos.longLeg.productId, side: 'SELL', size: pos.size },
        { symbol: pos.shortLeg.symbol, productId: pos.shortLeg.productId, side: 'BUY', size: pos.size },
      );
      const exitValue = fills.long.avgPrice - fills.short.avgPrice;
      const pnlPerUnit = exitValue - pos.netDebit;
      const pnlUsd = pnlPerUnit * pos.size * pos.contractValue;
      this.state.trades.push({
        id: pos.id,
        type: pos.type,
        openedAt: pos.openedAt,
        closedAt: new Date().toISOString(),
        reason,
        longStrike: pos.longLeg.strike,
        shortStrike: pos.shortLeg.strike,
        expiry: pos.expiry,
        netDebit: pos.netDebit,
        exitValue,
        pnlPerUnit,
        pnlUsd,
      });
      this.state.position = null;
      this.save();
      await this.notify.info(
        `CLOSED ${pos.type} (${reason}) | entry ${pos.netDebit.toFixed(2)} → exit ${exitValue.toFixed(2)} | ` +
          `P&L $${pnlUsd.toFixed(2)} (${((pnlPerUnit / pos.maxProfit) * 100).toFixed(0)}% of max profit)`,
      );
      return true;
    } catch (err) {
      this.halted = true;
      await this.notify.error(
        `FAILED to close ${pos.type}: ${(err as Error).message}. Bot HALTED — check positions on Delta manually.`,
      );
      return false;
    }
  }

  // ───────────── startup safety ─────────────

  /** Compare saved state with what the broker actually holds. Mismatch → halt. */
  async reconcile(): Promise<void> {
    const brokerPositions = (await this.broker.getPositions()).filter((p) =>
      new RegExp(`^[CP]-${this.cfg.UNDERLYING}-`).test(p.symbol),
    );
    const expected = new Map<string, number>();
    const pos = this.state.position;
    if (pos) {
      expected.set(pos.longLeg.symbol, pos.size);
      expected.set(pos.shortLeg.symbol, -pos.size);
    }
    const actual = new Map(brokerPositions.map((p) => [p.symbol, p.size]));

    const problems: string[] = [];
    for (const [sym, size] of expected) {
      if ((actual.get(sym) ?? 0) !== size) problems.push(`${sym}: expected ${size}, broker has ${actual.get(sym) ?? 0}`);
    }
    for (const [sym, size] of actual) {
      if (!expected.has(sym)) problems.push(`${sym}: broker has ${size}, bot state has none`);
    }

    if (problems.length) {
      this.halted = true;
      await this.notify.error(
        `Position mismatch — bot HALTED:\n  ${problems.join('\n  ')}\n` +
          `Fix positions on the exchange (or edit/delete ${this.cfg.STATE_FILE}) and restart.`,
      );
    } else {
      logger.info(`Reconcile OK (${pos ? `${pos.type} open` : 'flat'}).`);
    }
  }
}
