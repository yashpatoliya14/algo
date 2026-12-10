import type { IBroker } from '../IBroker.js';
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
} from '../../types.js';
import { parseDdMmYy, timeframeMs } from '../../utils/time.js';
import { DeltaClient } from './DeltaClient.js';

const OPTION_SYMBOL = /^([CP])-([A-Z0-9]+)-(\d+(?:\.\d+)?)-(\d{6})$/;
const CANDLES_PER_REQUEST = 1000;

const num = (v: unknown, fallback = 0): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** Live adapter for Delta Exchange (India). Public endpoints work without API keys. */
export class DeltaBroker implements IBroker {
  readonly name = 'delta';
  private readonly productCache = new Map<string, ProductInfo>();

  constructor(
    readonly client: DeltaClient,
    private readonly expiryTimeUtc: string,
  ) {}

  // ───────────── market data (public) ─────────────

  async getCandles(symbol: string, resolution: string, startSec: number, endSec: number): Promise<Candle[]> {
    const stepSec = (timeframeMs(resolution) / 1000) * CANDLES_PER_REQUEST;
    const bySec = new Map<number, Candle>();
    for (let from = startSec; from < endSec; from += stepSec) {
      const to = Math.min(from + stepSec, endSec);
      const { result } = await this.client.get<any[]>('/v2/history/candles', {
        resolution,
        symbol,
        start: from,
        end: to,
      });
      for (const c of result ?? []) {
        const candle: Candle = {
          time: num(c.time),
          open: num(c.open),
          high: num(c.high),
          low: num(c.low),
          close: num(c.close),
          volume: num(c.volume),
        };
        bySec.set(candle.time, candle);
      }
    }
    return [...bySec.values()].sort((a, b) => a.time - b.time);
  }

  async getSpotPrice(symbol: string): Promise<number> {
    const { result } = await this.client.get<any>(`/v2/tickers/${encodeURIComponent(symbol)}`);
    const price = num(result?.spot_price) || num(result?.mark_price) || num(result?.close);
    if (!price) throw new Error(`No price in ticker for ${symbol}`);
    return price;
  }

  async getOptionChain(underlying: string): Promise<OptionQuote[]> {
    const { result } = await this.client.get<any[]>('/v2/tickers', {
      contract_types: 'call_options,put_options',
      underlying_asset_symbols: underlying,
    });
    return (result ?? []).map((t) => this.toQuote(t)).filter((q): q is OptionQuote => q !== null);
  }

  async getQuotes(symbols: string[]): Promise<Record<string, OptionQuote>> {
    const out: Record<string, OptionQuote> = {};
    await Promise.all(
      symbols.map(async (s) => {
        const { result } = await this.client.get<any>(`/v2/tickers/${encodeURIComponent(s)}`);
        const q = this.toQuote(result);
        if (!q) throw new Error(`Could not parse ticker for ${s}`);
        out[s] = q;
      }),
    );
    return out;
  }

  async getTicker(symbol: string): Promise<Quote> {
    const { result } = await this.client.get<any>(`/v2/tickers/${encodeURIComponent(symbol)}`);
    if (!result) throw new Error(`No ticker for ${symbol}`);
    return {
      symbol,
      productId: num(result.product_id),
      bid: num(result.quotes?.best_bid),
      ask: num(result.quotes?.best_ask),
      mark: num(result.mark_price),
    };
  }

  async getProduct(symbol: string): Promise<ProductInfo> {
    const cached = this.productCache.get(symbol);
    if (cached) return cached;
    const { result } = await this.client.get<any>(`/v2/products/${encodeURIComponent(symbol)}`);
    const info: ProductInfo = {
      id: num(result.id),
      symbol: result.symbol,
      tickSize: num(result.tick_size, 0.1),
      contractValue: num(result.contract_value, 1),
    };
    this.productCache.set(symbol, info);
    return info;
  }

  // ───────────── trading (authenticated) ─────────────

  async placeOrder(req: OrderRequest): Promise<OrderResult> {
    const body: Record<string, unknown> = {
      product_id: req.productId,
      size: req.size,
      side: req.side === 'BUY' ? 'buy' : 'sell',
      order_type: req.orderType === 'market' ? 'market_order' : 'limit_order',
    };
    if (req.orderType === 'limit_ioc') {
      if (req.limitPrice === undefined) throw new Error('limitPrice required for limit_ioc');
      body.limit_price = String(req.limitPrice);
      body.time_in_force = 'ioc';
    }
    if (req.clientOrderId) body.client_order_id = req.clientOrderId.slice(0, 32);
    if (req.reduceOnly) body.reduce_only = true;

    const { result } = await this.client.post<any>('/v2/orders', body);
    let order = result;
    // If the exchange has not finalised the order yet, read it back once.
    if (order?.state === 'pending' || order?.state === 'open') {
      try {
        await new Promise((r) => setTimeout(r, 500));
        order = (await this.client.get<any>(`/v2/orders/${order.id}`, undefined, true)).result;
      } catch {
        /* keep the POST result */
      }
    }
    const size = num(order.size, req.size);
    const unfilled = num(order.unfilled_size, 0);
    return {
      orderId: String(order.id),
      filledSize: size - unfilled,
      avgPrice: num(order.average_fill_price, req.limitPrice ?? 0),
      state: String(order.state),
    };
  }

  async placeStopOrder(req: StopOrderRequest): Promise<OrderStatus> {
    const body: Record<string, unknown> = {
      product_id: req.productId,
      size: req.size,
      side: req.side === 'BUY' ? 'buy' : 'sell',
      order_type: 'market_order',
      stop_order_type: 'stop_loss_order',
      stop_price: String(req.stopPrice),
      stop_trigger_method: req.trigger,
      time_in_force: 'gtc',
      reduce_only: true,
    };
    if (req.clientOrderId) body.client_order_id = req.clientOrderId.slice(0, 32);
    const { result } = await this.client.post<any>('/v2/orders', body);
    return this.toStatus(result);
  }

  async editStopOrder(productId: number, orderId: string, size: number, stopPrice: number): Promise<OrderStatus> {
    const { result } = await this.client.put<any>('/v2/orders', {
      id: Number(orderId),
      product_id: productId,
      size,
      stop_price: String(stopPrice),
    });
    return this.toStatus(result);
  }

  async cancelOrder(productId: number, orderId: string): Promise<void> {
    await this.client.delete('/v2/orders', { id: Number(orderId), product_id: productId });
  }

  async getOrder(orderId: string): Promise<OrderStatus> {
    const { result } = await this.client.get<any>(`/v2/orders/${encodeURIComponent(orderId)}`, undefined, true);
    return this.toStatus(result);
  }

  async getOpenStopOrders(productId: number): Promise<OpenStopOrder[]> {
    const { result } = await this.client.get<any[]>(
      '/v2/orders',
      { product_ids: String(productId), states: 'open,pending' },
      true,
    );
    return (result ?? [])
      .filter((o) => o?.stop_order_type && num(o?.product_id) === productId)
      .map((o) => ({
        orderId: String(o.id),
        clientOrderId: String(o.client_order_id ?? ''),
        productId: num(o.product_id),
        side: String(o.side).toLowerCase() === 'buy' ? ('BUY' as const) : ('SELL' as const),
        size: num(o.unfilled_size ?? o.size),
        stopPrice: num(o.stop_price),
      }));
  }

  async getPositions(): Promise<BrokerPosition[]> {
    const { result } = await this.client.get<any[]>('/v2/positions/margined', undefined, true);
    return (result ?? [])
      .map((p) => ({
        symbol: String(p.product_symbol ?? p.product?.symbol ?? ''),
        productId: num(p.product_id),
        size: num(p.size),
        entryPrice: num(p.entry_price),
      }))
      .filter((p) => p.size !== 0);
  }

  async getBalances(): Promise<Balance[]> {
    const { result } = await this.client.get<any[]>('/v2/wallet/balances', undefined, true);
    return (result ?? []).map((b) => ({
      asset: String(b.asset_symbol ?? b.asset?.symbol ?? '?'),
      balance: num(b.balance),
      available: num(b.available_balance),
    }));
  }

  // ───────────── helpers ─────────────

  private toStatus(o: any): OrderStatus {
    return {
      orderId: String(o?.id),
      state: String(o?.state),
      filledSize: num(o?.size) - num(o?.unfilled_size),
      avgPrice: num(o?.average_fill_price),
    };
  }

  private toQuote(t: any): OptionQuote | null {
    const m = OPTION_SYMBOL.exec(String(t?.symbol ?? ''));
    if (!m) return null;
    return {
      symbol: t.symbol,
      productId: num(t.product_id),
      type: m[1] === 'C' ? 'CALL' : 'PUT',
      strike: num(t.strike_price, num(m[3])),
      expiry: parseDdMmYy(m[4]!, this.expiryTimeUtc),
      bid: num(t.quotes?.best_bid),
      ask: num(t.quotes?.best_ask),
      mark: num(t.mark_price),
      oi: num(t.oi),
    };
  }
}
