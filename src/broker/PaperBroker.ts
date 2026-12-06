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
  ProductInfo,
} from '../types.js';

interface PaperBook {
  cashUsd: number;
  positions: Record<string, BrokerPosition>;
  orderSeq: number;
}

/**
 * Paper trading: real market data from `data` (Delta public API), simulated fills.
 * Buys fill at the ask, sells at the bid (falls back to mark price if the book side is empty).
 * A limit IOC order that would not fill at the current quote is rejected, like on the exchange.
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
  getProduct(symbol: string): Promise<ProductInfo> {
    return this.data.getProduct(symbol);
  }

  async placeOrder(req: OrderRequest): Promise<OrderResult> {
    const quote = (await this.data.getQuotes([req.symbol]))[req.symbol]!;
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

    const signed = req.side === 'BUY' ? req.size : -req.size;
    const existing = this.book.positions[req.symbol];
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
    return { orderId, filledSize: req.size, avgPrice: fillPrice, state: 'closed' };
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
