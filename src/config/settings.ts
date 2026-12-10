// ─────────────────────────────────────────────────────────────────────────────
// Bot settings (not secret, kept in git).
//
// .env holds only the secrets and the run mode (MODE, DELTA_ENV, API keys,
// Telegram). Everything you tune lives here.
//
// Any key below can still be overridden for one run with an environment
// variable of the same name, e.g.  ST_CONTRACTS=2 npm start
// ─────────────────────────────────────────────────────────────────────────────

export const settings = {
  // ───────── General ─────────
  LOG_LEVEL: 'info', // trace | debug | info | warn | error
  PAPER_START_BALANCE: 10000, // paper account start balance (USD)

  // ───────── Execution ─────────
  ORDER_TYPE: 'limit_ioc', // limit_ioc (price-protected) | market
  ORDER_SLIPPAGE_PCT: 0.03, // limit price = ask*(1+x) for buys, bid*(1-x) for sells
  ORDER_RETRIES: 2,
  CANDLE_CLOSE_DELAY_SEC: 15, // wait after the candle boundary before reading the closed candle
  RECONCILE_ON_START: true, // compare the bot's state with the exchange at startup

  // ═════════ Supertrend + EMA covered-option strategy ═════════
  // Entry, checked on every closed ST_ENTRY_TIMEFRAME (15m) candle:
  //   EMA 9 crosses ABOVE EMA 15 while the 1h Supertrend is UP   → BUY future + SELL nearest-expiry call
  //   EMA 9 crosses BELOW EMA 15 while the 1h Supertrend is DOWN → SELL future + SELL nearest-expiry put
  //   (a cross against the Supertrend, or a Supertrend flip alone, does nothing)
  // Exit: stop at the break-even of the combined payoff (moves when the option is rolled),
  //   take-profit at ST_TAKE_PROFIT_PCT of the max profit, or the opposite signal (reverses).
  //   After a stop or take-profit the bot stays flat until the next signal.
  ST_TIMEFRAME: '1h', // Supertrend timeframe: 15m | 30m | 1h | 2h | 4h
  ST_ATR_PERIOD: 10,
  ST_FACTOR: 3,
  ST_WARMUP_CANDLES: 200,
  ST_ENTRY_TIMEFRAME: '15m', // EMA crossover timeframe (the bot checks for entries at each of its candle closes)
  ST_EMA_FAST: 9,
  ST_EMA_SLOW: 15,
  ST_ENTRY_WARMUP_CANDLES: 200, // entry-timeframe candles loaded for the EMAs
  ST_TAKE_PROFIT_PCT: 0.5, // close when open P&L ≥ this share of the max profit at expiry (0.5 = 50%); 0 = off
  ST_FUTURE_SYMBOL: 'BTCUSD', // perpetual future traded and watched for the stop
  ST_CONTRACTS: 1, // lots of the future (1 lot = 0.001 BTC); the option lots match it. LOTS in .env overrides this.
  ST_STRIKE_STEPS: 0, // 0 = ATM, 1 = one strike OTM, …
  ST_MIN_MINUTES_TO_EXPIRY: 60, // "0DTE" = nearest expiry with at least this much time left
  ST_ROLL_MINUTES: 10, // buy the option back this long before expiry…
  ST_ROLL: true, // …and sell the next expiry's option (false = keep the future alone)
  ST_ROLL_SAME_STRIKE: true, // roll into the SAME strike (may be OTM/ITM by then); not listed/liquid → ATM ± ST_STRIKE_STEPS
  // LOTS changed in .env + restart → at startup the open position is resized (future + option) to the new LOTS.
  ST_POLL_SEC: 10, // how often the stop and roll are checked
  ST_STATE_FILE: 'data/supertrend-state.json',

  // Stop-market order kept ON DELTA for the future (protects the position if the bot/VPS is down).
  // It sits a little beyond the break-even, so the bot's own stop (exactly at break-even) acts first.
  ST_EXCHANGE_STOP: true,
  ST_EXCHANGE_STOP_BUFFER_PCT: 0.002, // 0.2% beyond the break-even (~100 points at 50k)
  ST_EXCHANGE_STOP_TRIGGER: 'mark_price', // mark_price | last_traded_price | spot_price

  // Telegram gets: bot started, position opened, position closed, a status report every N hours, and alerts.
  TG_STATUS_EVERY_HOURS: 2, // status report (Supertrend, position, stops, open P&L) every N hours; 0 = off
  // true = anyone who opens the bot and presses Start gets all of these messages (/stop to leave), on top of
  // TELEGRAM_CHAT_ID. false = only the chat IDs in TELEGRAM_CHAT_ID receive anything.
  TG_OPEN_SUBSCRIBE: true,
  TG_SUBSCRIBERS_FILE: 'data/telegram-subscribers.json', // chats that pressed Start (kept across restarts)

  // Backtest (npm run backtest)
  ST_BT_IV: 0.6, // constant IV for Black-Scholes option prices
  ST_BT_STRIKE_STEP: 200, // Delta BTC daily strikes are 200 apart
  ST_BT_HALF_SPREAD_PCT: 0.01, // option bid/ask half-spread
  ST_BT_FUT_FEE_PCT: 0.0005, // future fee per side, of notional (check Delta's fee page)
  ST_BT_OPT_FEE_PCT: 0.0003, // option fee per side, of underlying notional (check Delta's fee page)

  // ───────── Options market ─────────
  UNDERLYING: 'BTC', // option underlying
  EXPIRY_TIME_UTC: '12:00', // Delta India options settle 12:00 UTC (17:30 IST)
  MAX_BID_ASK_PCT: 0.25, // skip an option if (ask-bid)/mid is wider than this
  MIN_OI: 0, // minimum open interest of the option sold

  // Backtest data
  BT_DAYS: 365, // history length (npm run backtest)
  BT_FROM: '', // or a start date, e.g. BT_FROM=2025-01-01 npm run backtest (overrides BT_DAYS); results are also split by year
  BT_CONTRACT_VALUE: 0.001, // BTC per option contract (Delta India)
};
