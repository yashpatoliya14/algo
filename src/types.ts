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
export type OptionType = 'CALL' | 'PUT';
export type Side = 'BUY' | 'SELL';

/** Best bid/ask and mark of any contract (futures or options). Prices are per 1 unit of underlying. */
export interface Quote {
  symbol: string;
  productId: number;
  bid: number;
  ask: number;
  mark: number;
}

/** One option contract with its current quote. Prices are per 1 unit of underlying (Delta convention). */
export interface OptionQuote extends Quote {
  type: OptionType;
  strike: number;
  expiry: Date;
  oi: number;
}

export interface ProductInfo {
  id: number;
  symbol: string;
  tickSize: number;
  /** Units of underlying per contract (e.g. 0.001 BTC). */
  contractValue: number;
}

/** STOP_LOSS = break-even stop, EXCHANGE_STOP = the stop order on Delta fired, MANUAL = backtest end. */
export type ExitReason = 'STOP_LOSS' | 'EXCHANGE_STOP' | 'REVERSAL' | 'MANUAL';

export interface OrderRequest {
  symbol: string;
  productId: number;
  side: Side;
  size: number;
  orderType: 'limit_ioc' | 'market';
  limitPrice?: number;
  clientOrderId?: string;
  /** Only reduce an existing position, never open or flip one (used when closing a future). */
  reduceOnly?: boolean;
}

export type StopTrigger = 'mark_price' | 'last_traded_price' | 'spot_price';

/** Stop-market order resting on the exchange: becomes a market order when the trigger price crosses `stopPrice`. */
export interface StopOrderRequest {
  symbol: string;
  productId: number;
  side: Side;
  size: number;
  stopPrice: number;
  trigger: StopTrigger;
  clientOrderId?: string;
}

/** pending = waiting for its trigger; closed = triggered and filled; cancelled; open = triggered, resting. */
export interface OrderStatus {
  orderId: string;
  state: string;
  filledSize: number;
  avgPrice: number;
}

/** A stop order still resting on the exchange (not triggered yet). */
export interface OpenStopOrder {
  orderId: string;
  /** The client id the bot gave it (st-stop-…); empty for orders placed by hand. */
  clientOrderId: string;
  productId: number;
  side: Side;
  size: number;
  stopPrice: number;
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

// ───────────── Covered position ─────────────

/** LONG = long future + short call (bullish);  SHORT = short future + short put (bearish). */
export type CoveredDirection = 'LONG' | 'SHORT';

export interface CoveredLeg {
  symbol: string;
  productId: number;
  side: Side;
  size: number;
  entryPrice: number;
  /** Units of underlying per contract. */
  contractValue: number;
}

export interface ShortOptionLeg extends CoveredLeg {
  type: OptionType;
  strike: number;
  expiry: string; // ISO
}

export interface CoveredPosition {
  id: string;
  direction: CoveredDirection;
  underlying: string;
  future: CoveredLeg;
  /** Null between an expiry and the next roll, or when rolling is off. */
  option: ShortOptionLeg | null;
  /** USD already booked: options bought back or expired. */
  realizedUsd: number;
  /** Total option premium received, USD (for reporting). */
  premiumUsd: number;
  rolls: number;
  /** Strike to sell again at each roll (ST_ROLL_SAME_STRIKE): the strike first sold. */
  rollStrike?: number;
  /** Break-even of the expiry payoff on the losing side = stop level. Null = no break-even (exit). */
  stopLevel: number | null;
  /** Stop-market order on the exchange for the future (backstop when the bot is down). */
  stopOrderId: string | null;
  /** Its trigger price: the break-even pushed out by ST_EXCHANGE_STOP_BUFFER_PCT. */
  exchangeStop: number | null;
  openedAt: string; // ISO
  signalCandleTime: number;
}

export interface CoveredTrade {
  id: string;
  direction: CoveredDirection;
  openedAt: string;
  closedAt: string;
  reason: ExitReason;
  futureEntry: number;
  futureExit: number;
  stopLevel: number | null;
  rolls: number;
  premiumUsd: number;
  pnlUsd: number;
}
