import type { IBroker } from '../broker/IBroker.js';
import type { Side } from '../types.js';
import { logger } from '../utils/logger.js';
import type { Notifier } from '../utils/notifier.js';

export interface ExecParams {
  orderType: 'limit_ioc' | 'market';
  slippagePct: number;
  retries: number;
}

export interface LegSpec {
  symbol: string;
  productId: number;
  side: Side;
  size: number;
  reduceOnly?: boolean;
}

export interface Fill {
  size: number;
  avgPrice: number;
}

export class LegFillError extends Error {
  constructor(
    message: string,
    readonly filled: Fill,
  ) {
    super(message);
    this.name = 'LegFillError';
  }
}

const opposite = (side: Side): Side => (side === 'BUY' ? 'SELL' : 'BUY');

const roundToTick = (price: number, tick: number, dir: 'up' | 'down') => {
  const steps = price / tick;
  const rounded = (dir === 'up' ? Math.ceil(steps - 1e-9) : Math.floor(steps + 1e-9)) * tick;
  return Number(rounded.toFixed(8));
};

/**
 * Places spread legs in a safe order:
 *   open : BUY long leg first, then SELL short leg (never naked short)
 *   close: BUY back short leg first, then SELL long leg
 * If the second leg fails, the first leg is unwound.
 */
export class OrderExecutor {
  constructor(
    private readonly broker: IBroker,
    private readonly p: ExecParams,
    /** When set, every fill and unwind is also sent to Telegram. */
    private readonly notify?: Notifier,
  ) {}

  private async say(level: 'info' | 'warn' | 'error', message: string): Promise<void> {
    if (this.notify) await this.notify.send(level, message);
    else logger[level](message);
  }

  async openSpread(long: LegSpec, short: LegSpec): Promise<{ long: Fill; short: Fill }> {
    const [l, s] = await this.openPair(long, short);
    return { long: l, short: s };
  }

  /**
   * Opens `first`, then `second`. If `second` fails, whatever filled of it and all of `first`
   * are reversed, so a failed open never leaves a lone leg behind.
   */
  async openPair(first: LegSpec, second: LegSpec): Promise<[Fill, Fill]> {
    const firstFill = await this.executeLeg(first); // throws if it can't fill → nothing to unwind except partial
    try {
      return [firstFill, await this.executeLeg(second)];
    } catch (err) {
      const partial = err instanceof LegFillError ? err.filled.size : 0;
      await this.say('error', `Second leg ${second.symbol} failed (${(err as Error).message}). Unwinding ${first.symbol}…`);
      if (partial > 0) {
        await this.executeLeg({ ...second, side: opposite(second.side), size: partial }).catch((e) =>
          this.say('error', `UNWIND FAILED for ${second.symbol}: ${(e as Error).message} — CHECK MANUALLY`),
        );
      }
      await this.executeLeg({ ...first, side: opposite(first.side), size: firstFill.size }).catch((e) =>
        this.say('error', `UNWIND FAILED for ${first.symbol}: ${(e as Error).message} — CHECK MANUALLY`),
      );
      throw err;
    }
  }

  async closeSpread(long: LegSpec, short: LegSpec): Promise<{ long: Fill; short: Fill }> {
    const shortFill = await this.executeLeg({ ...short, side: 'BUY' });
    const longFill = await this.executeLeg({ ...long, side: 'SELL' });
    return { long: longFill, short: shortFill };
  }

  /** Fill `size` contracts, retrying the remainder with wider slippage. */
  async executeLeg(leg: LegSpec): Promise<Fill> {
    const product = await this.broker.getProduct(leg.symbol);
    let remaining = leg.size;
    let cost = 0;

    for (let attempt = 0; attempt <= this.p.retries && remaining > 0; attempt++) {
      let limitPrice: number | undefined;
      if (this.p.orderType === 'limit_ioc') {
        const q = await this.broker.getTicker(leg.symbol);
        const slip = this.p.slippagePct * (attempt + 1);
        const ref = leg.side === 'BUY' ? (q.ask > 0 ? q.ask : q.mark) : q.bid > 0 ? q.bid : q.mark;
        if (!(ref > 0)) throw new LegFillError(`No price available for ${leg.symbol}`, this.fill(leg.size - remaining, cost));
        limitPrice =
          leg.side === 'BUY'
            ? roundToTick(ref * (1 + slip), product.tickSize, 'up')
            : Math.max(product.tickSize, roundToTick(ref * (1 - slip), product.tickSize, 'down'));
      }

      const res = await this.broker.placeOrder({
        symbol: leg.symbol,
        productId: leg.productId,
        side: leg.side,
        size: remaining,
        orderType: this.p.orderType,
        limitPrice,
        clientOrderId: `bot-${Date.now()}`,
        reduceOnly: leg.reduceOnly,
      });
      await this.say(
        res.filledSize > 0 ? 'info' : 'warn',
        `Order ${leg.side} ${remaining}x ${leg.symbol} @ ${limitPrice ?? 'MKT'} → filled ${res.filledSize} @ ${res.avgPrice} (${res.state})`,
      );
      cost += res.filledSize * res.avgPrice;
      remaining -= res.filledSize;
    }

    const filled = this.fill(leg.size - remaining, cost);
    if (remaining > 0) {
      throw new LegFillError(`${leg.side} ${leg.symbol}: only ${filled.size}/${leg.size} filled`, filled);
    }
    return filled;
  }

  private fill(size: number, cost: number): Fill {
    return { size, avgPrice: size > 0 ? cost / size : 0 };
  }
}
