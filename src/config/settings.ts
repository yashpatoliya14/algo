// ─────────────────────────────────────────────────────────────────────────────
// Bot settings (not secret, kept in git).
//
// .env holds only: which assets trade (TRADE_BTC / TRADE_XAUT), their lots (LOTS_BTC / LOTS_XAUT),
// Telegram and the Delta API keys. Everything else lives here.
//
// Any key below can still be overridden with an environment variable (or a .env line) of the same
// name, e.g.  MODE=live . A key of one asset takes the asset as prefix, e.g.  XAUT_ST_STOP_BUFFER_POINTS=3
// ─────────────────────────────────────────────────────────────────────────────

export const settings = {
  // ───────── General ─────────
  MODE: 'paper', // paper = real Delta quotes, simulated fills | live = REAL orders on Delta
  DELTA_ENV: 'production', // production (api.india.delta.exchange) | testnet (needs testnet API keys)
  LOG_LEVEL: 'info', // trace | debug | info | warn | error
  PAPER_START_BALANCE: 10000, // paper account start balance (USD), per asset

  // ───────── Execution ─────────
  ORDER_TYPE: 'limit_ioc', // limit_ioc (price-protected) | market
  ORDER_SLIPPAGE_PCT: 0.03, // limit price = ask*(1+x) for buys, bid*(1-x) for sells
  ORDER_RETRIES: 2,
  CANDLE_CLOSE_DELAY_SEC: 15, // wait after the candle boundary before reading the closed candle
  RECONCILE_ON_START: true, // compare the bot's state with the exchange at startup

  // ═════════ Supertrend covered-option strategy (same rules on every asset switched on) ═════════
  // Flip UP   → BUY future + SELL nearest-expiry ATM call
  // Flip DOWN → SELL future + SELL nearest-expiry ATM put
  // Stop = break-even of the combined payoff ± the asset's ST_STOP_BUFFER_POINTS (moves when the option is rolled)
  ST_TIMEFRAME: '4h', // 15m | 30m | 1h | 2h | 4h
  ST_ATR_PERIOD: 10,
  ST_FACTOR: 3,
  ST_WARMUP_CANDLES: 200,
  ST_ENTER_ON_START: true, // flat at startup → open in the CURRENT trend now (not if this trend was already traded)
  ST_STRIKE_STEPS: 0, // 0 = ATM, 1 = one strike OTM, …
  ST_MIN_MINUTES_TO_EXPIRY: 60, // "0DTE" = nearest expiry with at least this much time left
  ST_ROLL_MINUTES: 10, // buy the option back this long before expiry…
  ST_ROLL: true, // …and sell the next expiry's option (false = keep the future alone)
  ST_ROLL_SAME_STRIKE: false, // false = sell the ATM option again at every roll; true = roll into the SAME strike
  // LOTS_BTC / LOTS_XAUT changed in .env + restart → at startup the open position is resized (future + option).
  ST_POLL_SEC: 10, // how often the stop and roll are checked

  // Stop-market order kept ON DELTA for the future (protects the position if the bot/VPS is down).
  // It sits a little beyond the bot's stop (break-even ± buffer), so the bot's own stop acts first.
  ST_EXCHANGE_STOP: true,
  ST_EXCHANGE_STOP_BUFFER_PCT: 0.002, // 0.2% beyond the bot's stop (~200 points on BTC at 100k, ~7 on gold)
  ST_EXCHANGE_STOP_TRIGGER: 'mark_price', // mark_price | last_traded_price | spot_price

  // Telegram gets: bot started, position opened, position closed, a status report every N hours, and alerts.
  TG_STATUS_EVERY_HOURS: 4, // status report (Supertrend, position, stops, open P&L) every N hours; 0 = off
  // true = anyone who opens the bot and presses Start gets all of these messages (/stop to leave), on top of
  // TELEGRAM_CHAT_ID. false = only the chat IDs in TELEGRAM_CHAT_ID receive anything.
  TG_OPEN_SUBSCRIBE: true,
  TG_SUBSCRIBERS_FILE: 'data/telegram-subscribers.json', // chats that pressed Start (kept across restarts)
  // The owner (TELEGRAM_ADMIN_ID in .env) controls the bot from Telegram: /panel → Start, Stop, Lots, Status.

  // ───────── Options market ─────────
  MAX_BID_ASK_PCT: 0.25, // skip an option if (ask-bid)/mid is wider than this
  MIN_OI: 0, // minimum open interest of the option sold

  // Backtest data
  BT_DAYS: 730, // history length (npm run backtest): 2 years (XAUTUSD only exists on Delta since Apr 2026)
};

// ═════════ Assets ═════════
// Each asset runs the strategy on its own: own position, own stop, own lots, own state file.
// TRADE_<ASSET> and LOTS_<ASSET> in .env override TRADE and LOTS below.
export const assets = {
  BTC: {
    TRADE: true, // TRADE_BTC in .env
    LOTS: 1, // LOTS_BTC in .env (the old LOTS= still works for BTC). 1 lot = 0.001 BTC; the option lots match it
    ST_FUTURE_SYMBOL: 'BTCUSD', // perpetual future traded and watched for the stop
    UNDERLYING: 'BTC', // option underlying
    EXPIRY_TIME_UTC: '12:00', // Delta India BTC daily options settle 12:00 UTC (17:30 IST)
    ST_STOP_BUFFER_POINTS: 100, // stop 100 points beyond the break-even (LONG: below it, SHORT: above it)
    ST_STATE_FILE: 'data/supertrend-state.json',
    TG_MAX_LOTS: 20, // highest lots the owner can set from Telegram (guards against a typo)
    BT_CONTRACT_VALUE: 0.001, // BTC per contract (future and option)
    // Backtest (npm run backtest)
    ST_BT_IV: 0.6, // constant IV for Black-Scholes option prices
    ST_BT_STRIKE_STEP: 200, // Delta BTC daily strikes are 200 apart
    ST_BT_HALF_SPREAD_PCT: 0.01, // option bid/ask half-spread
    ST_BT_FUT_FEE_PCT: 0.0005, // BTCUSD taker fee 0.05% of notional
    ST_BT_OPT_FEE_PCT: 0.0003, // option fee per side, of underlying notional (Delta: 0.01%, capped at 3.5% of premium)
  },
  XAUT: {
    TRADE: false, // TRADE_XAUT in .env
    LOTS: 1, // LOTS_XAUT in .env. 1 lot = 0.001 XAUT (Tether Gold, 1 XAUT = 1 troy ounce)
    ST_FUTURE_SYMBOL: 'XAUTUSD', // Delta perpetual (Delta has no dated XAUT futures)
    UNDERLYING: 'XAUT',
    EXPIRY_TIME_UTC: '16:00', // Delta XAUT daily options settle 16:00 UTC (21:30 IST)
    ST_STOP_BUFFER_POINTS: 5, // gold ≈ 3,700: 5 points ≈ 0.13% (BTC's 100 points ≈ 0.12%)
    ST_STATE_FILE: 'data/supertrend-xaut-state.json',
    TG_MAX_LOTS: 500, // 1 lot ≈ $4 of gold, so more lots than BTC are normal (500 lots = 0.5 XAUT)
    BT_CONTRACT_VALUE: 0.001, // XAUT per contract (future and option)
    ST_BT_IV: 0.35, // XAUT daily ATM IV on Delta was 31–43% (Dec 2026)
    ST_BT_STRIKE_STEP: 10, // XAUT strikes are 10 apart near the money
    ST_BT_HALF_SPREAD_PCT: 0.02, // thinner book than BTC
    ST_BT_FUT_FEE_PCT: 0.0001, // XAUTUSD taker fee 0.01%
    ST_BT_OPT_FEE_PCT: 0.0001, // XAUT option taker fee 0.01% of notional
  },
};
