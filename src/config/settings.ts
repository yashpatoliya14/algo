// ─────────────────────────────────────────────────────────────────────────────
// Bot settings (not secret, kept in git).
//
// .env holds only the secrets and the run mode (MODE, DELTA_ENV, API keys,
// Telegram). Everything you tune lives here.
//
// Any key below can still be overridden for one run with an environment
// variable of the same name, e.g.  ST_CONTRACTS=2 npm run start:supertrend
// ─────────────────────────────────────────────────────────────────────────────

export const settings = {
  // ───────── General ─────────
  LOG_LEVEL: 'info', // trace | debug | info | warn | error
  PAPER_START_BALANCE: 10000, // paper account start balance (USD)

  // ───────── Execution (both bots) ─────────
  ORDER_TYPE: 'limit_ioc', // limit_ioc (price-protected) | market
  ORDER_SLIPPAGE_PCT: 0.03, // limit price = ask*(1+x) for buys, bid*(1-x) for sells
  ORDER_RETRIES: 2,
  CANDLE_CLOSE_DELAY_SEC: 15, // wait after the candle boundary before reading the closed candle
  RECONCILE_ON_START: true, // compare the bot's state with the exchange at startup

  // ═════════ Supertrend covered-option bot (npm run start:supertrend) ═════════
  // Flip UP   → BUY future + SELL nearest-expiry call
  // Flip DOWN → SELL future + SELL nearest-expiry put
  // Stop = break-even of the combined payoff (moves when the option is rolled)
  ST_TIMEFRAME: '1h', // 15m | 30m | 1h | 2h | 4h
  ST_ATR_PERIOD: 10,
  ST_FACTOR: 3,
  ST_WARMUP_CANDLES: 200,
  ST_FUTURE_SYMBOL: 'BTCUSD', // perpetual future traded and watched for the stop
  ST_CONTRACTS: 1, // future contracts (0.001 BTC each); the option quantity matches it
  ST_STRIKE_STEPS: 0, // 0 = ATM, 1 = one strike OTM, …
  ST_MIN_MINUTES_TO_EXPIRY: 60, // "0DTE" = nearest expiry with at least this much time left
  ST_ROLL_MINUTES: 10, // buy the option back this long before expiry…
  ST_ROLL: true, // …and sell the next expiry's option (false = keep the future alone)
  ST_POLL_SEC: 10, // how often the stop and roll are checked
  ST_STATE_FILE: 'data/supertrend-state.json',

  // Stop-market order kept ON DELTA for the future (protects the position if the bot/VPS is down).
  // It sits a little beyond the break-even, so the bot's own stop (exactly at break-even) acts first.
  ST_EXCHANGE_STOP: true,
  ST_EXCHANGE_STOP_BUFFER_PCT: 0.002, // 0.2% beyond the break-even (~100 points at 50k)
  ST_EXCHANGE_STOP_TRIGGER: 'mark_price', // mark_price | last_traded_price | spot_price

  ST_TG_HOURLY_STATUS: true, // Telegram report after every candle: Supertrend, position, stops, open P&L

  // Supertrend backtest (BT_DAYS below also applies)
  ST_BT_IV: 0.6, // constant IV for Black-Scholes option prices
  ST_BT_STRIKE_STEP: 200, // Delta BTC daily strikes are 200 apart
  ST_BT_HALF_SPREAD_PCT: 0.01, // option bid/ask half-spread
  ST_BT_FUT_FEE_PCT: 0.0005, // future fee per side, of notional (check Delta's fee page)
  ST_BT_OPT_FEE_PCT: 0.0003, // option fee per side, of underlying notional (check Delta's fee page)

  // ═════════ EMA debit-spread bot (npm start) ═════════
  UNDERLYING: 'BTC', // option underlying (BTC / ETH)
  CANDLE_SYMBOL: 'BTCUSD', // symbol whose candles drive the EMA signal
  TIMEFRAME: '4h', // 1m,5m,15m,30m,1h,2h,4h,6h,1d (4h per plan; smaller only for testing)

  EMA_FAST: 9,
  EMA_SLOW: 15,
  WARMUP_CANDLES: 150,

  MIN_RR: 1.0, // max profit / max loss must be >= this
  TP_PCT: 0.7, // close when 70% of max profit is reached
  SL_PCT: 0, // 0 = off; 0.5 = exit at 50% loss of debit
  MAX_STRIKE_STEPS: 8, // how far OTM to search for the short leg
  CONTRACTS: 1, // contracts per leg
  MAX_BID_ASK_PCT: 0.25, // skip a strike if (ask-bid)/mid is wider than this
  MIN_OI: 0, // minimum open interest per leg
  PRICE_SOURCE: 'mid', // mid | mark | bidask — how the open spread is valued for TP/SL

  EXPIRY_MIN_HOURS: 48, // pick the nearest expiry with at least this much time left
  EXPIRY_TIME_UTC: '12:00', // Delta India options settle 12:00 UTC (17:30 IST)
  EXPIRY_EXIT_MINUTES: 60, // close the spread this many minutes before expiry
  ROLL_ON_EXPIRY: false, // after an expiry exit, reopen in the same direction if trend unchanged
  TP_POLL_SEC: 20,
  STATE_FILE: 'data/state.json',

  // EMA backtest
  BT_DAYS: 365,
  BT_IV: 0.55, // implied volatility used for Black-Scholes option prices
  BT_STRIKE_STEP: 500, // strike spacing of the synthetic option chain
  BT_DTE_DAYS: 7, // days to expiry for each new spread
  BT_HALF_SPREAD_PCT: 0.02, // simulated bid/ask half-spread
  BT_CONTRACT_VALUE: 0.001, // BTC per contract (Delta India BTC options)
};
