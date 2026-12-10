import fs from 'node:fs';
import path from 'node:path';
import type { IBroker } from './IBroker.js';
import type {
  Balance,
  BrokerPosition,
  Candle,
  OptionQuote,
  OrderRequest,
  OrderResult,
  OrderStatus,
  ProductInfo,
  Quote,
  StopOrderRequest,
  OpenStopOrder,
} from '../types.js';

interface PaperStop extends StopOrderRequest {
  status: OrderStatus;
}

interface PaperBook {
  cashUsd: number;
  positions: Record<string, BrokerPosition>;
  orderSeq: number;
  stops?: Record<string, PaperStop>;
}

/**
 * Paper trading: real market data from `data` (Delta public API), simulated fills.
 * Buys fill at the ask, sells at the bid (falls back to mark price if the book side is empty).
 * A limit IOC order that would not fill at the current quote is rejected, like on the exchange.
 * Stop orders rest in the book and trigger on the mark price whenever their status is read
 * (the bot reads it every few seconds), then fill like a reduce-only market order.
 * The paper book is saved to disk so restarts keep positions.
 */
export class PaperBroker implements IBroker {
  readonly name = 'paper';
  private book: PaperBook;

  constructor(
    private readonly data: IBroker,
    private readonly bookFile: string,
    startBalanceUsd: number,
  ) {
    this.book = this.load() ?? { cashUsd: startBalanceUsd, positions: {}, orderSeq: 0 };
  }

  getCandles(symbol: string, resolution: string, startSec: number, endSec: number): Promise<Candle[]> {
    return this.data.getCandles(symbol, resolution, startSec, endSec);
  }
  getSpotPrice(symbol: string): Promise<number> {
    return this.data.getSpotPrice(symbol);
  }
  getOptionChain(underlying: string): Promise<OptionQuote[]> {
    return this.data.getOptionChain(underlying);
  }
  getQuotes(symbols: string[]): Promise<Record<string, OptionQuote>> {
    return this.data.getQuotes(symbols);
  }
  getTicker(symbol: string): Promise<Quote> {
    return this.data.getTicker(symbol);
  }
  getProduct(symbol: string): Promise<ProductInfo> {
    return this.data.getProduct(symbol);
  }

  async placeOrder(req: OrderRequest): Promise<OrderResult> {
    const quote = await this.data.getTicker(req.symbol);
    const product = await this.data.getProduct(req.symbol);
    const orderId = `paper-${++this.book.orderSeq}`;

    const bookPrice = req.side === 'BUY' ? quote.ask : quote.bid;
    const fillPrice = bookPrice > 0 ? bookPrice : quote.mark;
    const limitBlocks =
      req.orderType === 'limit_ioc' &&
      req.limitPrice !== undefined &&
      (req.side === 'BUY' ? fillPrice > req.limitPrice : fillPrice < req.limitPrice);

    if (!(fillPrice > 0) || limitBlocks) {
      this.save();
      return { orderId, filledSize: 0, avgPrice: 0, state: 'cancelled' };
    }

    const existing = this.book.positions[req.symbol];
    let size = req.size;
    if (req.reduceOnly) {
      const reducible = existing && Math.sign(existing.size) === (req.side === 'BUY' ? -1 : 1) ? Math.abs(existing.size) : 0;
      size = Math.min(size, reducible);
      if (size === 0) {
        this.save();
        return { orderId, filledSize: 0, avgPrice: 0, state: 'cancelled' };
      }
    }
    const signed = req.side === 'BUY' ? size : -size;
    const newSize = (existing?.size ?? 0) + signed;
    if (newSize === 0) delete this.book.positions[req.symbol];
    else {
      this.book.positions[req.symbol] = {
        symbol: req.symbol,
        productId: req.productId,
        size: newSize,
        entryPrice: existing && Math.sign(existing.size) === Math.sign(newSize) ? existing.entryPrice : fillPrice,
      };
    }
    this.book.cashUsd -= signed * fillPrice * product.contractValue;
    this.save();
    return { orderId, filledSize: size, avgPrice: fillPrice, state: 'closed' };
  }

  async placeStopOrder(req: StopOrderRequest): Promise<OrderStatus> {
    const orderId = `paper-stop-${++this.book.orderSeq}`;
    const status: OrderStatus = { orderId, state: 'pending', filledSize: 0, avgPrice: 0 };
    (this.book.stops ??= {})[orderId] = { ...req, status };
    this.save();
    return { ...status };
  }

  async getOpenStopOrders(productId: number): Promise<OpenStopOrder[]> {
    return Object.values(this.book.stops ?? {})
      .filter((s) => s.status.state === 'pending' && s.productId === productId)
      .map((s) => ({
        orderId: s.status.orderId,
        clientOrderId: s.clientOrderId ?? '',
        productId: s.productId,
        side: s.side,
        size: s.size,
        stopPrice: s.stopPrice,
      }));
  }

  async editStopOrder(_productId: number, orderId: string, size: number, stopPrice: number): Promise<OrderStatus> {
    const stop = this.pendingStop(orderId);
    stop.size = size;
    stop.stopPrice = stopPrice;
    this.save();
    return { ...stop.status };
  }

  async cancelOrder(_productId: number, orderId: string): Promise<void> {
    this.pendingStop(orderId).status.state = 'cancelled';
    this.save();
  }

  async getOrder(orderId: string): Promise<OrderStatus> {
    const stop = this.book.stops?.[orderId];
    if (!stop) throw new Error(`Unknown paper order ${orderId}`);
    if (stop.status.state === 'pending') {
      const mark = (await this.data.getTicker(stop.symbol)).mark;
      const crossed = stop.side === 'SELL' ? mark <= stop.stopPrice : mark >= stop.stopPrice;
      if (crossed) {
        const fill = await this.placeOrder({ ...stop, orderType: 'market', reduceOnly: true });
        stop.status = { orderId, state: 'closed', filledSize: fill.filledSize, avgPrice: fill.avgPrice };
        this.save();
      }
    }
    return { ...stop.status };
  }

  private pendingStop(orderId: string): PaperStop {
    const stop = this.book.stops?.[orderId];
    if (!stop || stop.status.state !== 'pending') throw new Error(`Paper order ${orderId} is not pending`);
    return stop;
  }

  async getPositions(): Promise<BrokerPosition[]> {
    return Object.values(this.book.positions);
  }

  async getBalances(): Promise<Balance[]> {
    return [{ asset: 'USD (paper)', balance: this.book.cashUsd, available: this.book.cashUsd }];
  }

  private load(): PaperBook | null {
    try {
      return JSON.parse(fs.readFileSync(this.bookFile, 'utf8')) as PaperBook;
    } catch {
      return null;
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.bookFile), { recursive: true });
    const tmp = `${this.bookFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.book, null, 2));
    fs.renameSync(tmp, this.bookFile);
  }
}
