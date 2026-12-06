import type {
  Balance,
  BrokerPosition,
  Candle,
  OptionQuote,
  OrderRequest,
  OrderResult,
  ProductInfo,
} from '../types.js';

/**
 * Everything the strategy needs from an exchange. Add another platform by implementing this
 * interface (see DeltaBroker / PaperBroker) and wiring it in src/index.ts.
 */
export interface IBroker {
  readonly name: string;

  /** Candles between start and end (unix seconds), oldest first. */
  getCandles(symbol: string, resolution: string, startSec: number, endSec: number): Promise<Candle[]>;
  /** Current spot/index price of the underlying. */
  getSpotPrice(symbol: string): Promise<number>;
  /** All live options (every expiry) for the underlying, with quotes. */
  getOptionChain(underlying: string): Promise<OptionQuote[]>;
  /** Fresh quotes for specific option symbols. */
  getQuotes(symbols: string[]): Promise<Record<string, OptionQuote>>;
  getProduct(symbol: string): Promise<ProductInfo>;

  placeOrder(req: OrderRequest): Promise<OrderResult>;
  getPositions(): Promise<BrokerPosition[]>;
  getBalances(): Promise<Balance[]>;
}
