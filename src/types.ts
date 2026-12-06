/** A single OHLCV candle. `time` is the candle OPEN time in unix seconds (UTC). */
export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type Signal = 'BUY' | 'SELL';
export type SpreadType = 'BULL_CALL' | 'BEAR_PUT';
export type OptionType = 'CALL' | 'PUT';
export type Side = 'BUY' | 'SELL';

/** One option contract with its current quote. Prices are per 1 unit of underlying (Delta convention). */
export interface OptionQuote {
  symbol: string;
  productId: number;
  type: OptionType;
  strike: number;
  expiry: Date;
  bid: number;
  ask: number;
  mark: number;
  oi: number;
}

export interface ProductInfo {
  id: number;
  symbol: string;
  tickSize: number;
  /** Units of underlying per contract (e.g. 0.001 BTC). */
  contractValue: number;
}

export interface Leg {
  symbol: string;
  productId: number;
  type: OptionType;
  strike: number;
  side: Side;
  size: number;
  entryPrice: number;
}

export interface SpreadPosition {
  id: string;
  type: SpreadType;
  underlying: string;
  expiry: string; // ISO
  longLeg: Leg;
  shortLeg: Leg;
  /** Net premium paid per unit (long price − short price). This is the max loss per unit. */
  netDebit: number;
  /** Distance between strikes. */
  width: number;
  /** width − netDebit, per unit. */
  maxProfit: number;
  maxLoss: number;
  rr: number;
  /** Spread value at which the take-profit triggers. */
  tpValue: number;
  /** Spread value at which the stop-loss triggers (null = disabled). */
  slValue: number | null;
  size: number;
  contractValue: number;
  openedAt: string; // ISO
  signalCandleTime: number;
}

export type ExitReason = 'TAKE_PROFIT' | 'STOP_LOSS' | 'EXPIRY' | 'REVERSAL' | 'MANUAL';

export interface TradeRecord {
  id: string;
  type: SpreadType;
  openedAt: string;
  closedAt: string;
  reason: ExitReason;
  longStrike: number;
  shortStrike: number;
  expiry: string;
  netDebit: number;
  exitValue: number;
  pnlPerUnit: number;
  pnlUsd: number;
}

export interface OrderRequest {
  symbol: string;
  productId: number;
  side: Side;
  size: number;
  orderType: 'limit_ioc' | 'market';
  limitPrice?: number;
  clientOrderId?: string;
}

export interface OrderResult {
  orderId: string;
  filledSize: number;
  avgPrice: number;
  state: string;
}

export interface BrokerPosition {
  symbol: string;
  productId: number;
  /** Signed: positive = long, negative = short. */
  size: number;
  entryPrice: number;
}

export interface Balance {
  asset: string;
  balance: number;
  available: number;
}
