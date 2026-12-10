import type {
  Balance,
  BrokerPosition,
  Candle,
  OptionQuote,
  OrderRequest,
  OrderResult,
  OrderStatus,
  OpenStopOrder,
  ProductInfo,
  Quote,
  StopOrderRequest,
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
  /** Best bid/ask/mark of any contract: futures or options. */
  getTicker(symbol: string): Promise<Quote>;
  getProduct(symbol: string): Promise<ProductInfo>;

  placeOrder(req: OrderRequest): Promise<OrderResult>;
  /** Reduce-only stop-market order kept on the exchange (works even when the bot is down). */
  placeStopOrder(req: StopOrderRequest): Promise<OrderStatus>;
  editStopOrder(productId: number, orderId: string, size: number, stopPrice: number): Promise<OrderStatus>;
  cancelOrder(productId: number, orderId: string): Promise<void>;
  getOrder(orderId: string): Promise<OrderStatus>;
  /** Stop orders of this product still waiting for their trigger. */
  getOpenStopOrders(productId: number): Promise<OpenStopOrder[]>;
  getPositions(): Promise<BrokerPosition[]>;
  getBalances(): Promise<Balance[]>;
}
