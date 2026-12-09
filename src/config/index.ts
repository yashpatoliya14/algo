// Config = src/config/settings.ts (tuning, in git) + .env (secrets and run mode).
// An environment variable with a setting's name overrides it for that run.
import 'dotenv/config';
import { z } from 'zod';
import { settings } from './settings';

// Accepts true/false from settings.ts and "true"/"false" from an env override.
const bool = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());
const num = z.coerce.number();
const int = z.coerce.number().int();

const DELTA_URLS = {
  production: 'https://api.india.delta.exchange',
  testnet: 'https://cdn-ind.testnet.deltaex.org',
} as const;

const schema = z
  .object({
    MODE: z.enum(['paper', 'live']).default('paper'),

    DELTA_ENV: z.enum(['production', 'testnet']).default('production'),
    DELTA_BASE_URL: z.string().optional(),
    DELTA_API_KEY: z.string().default(''),
    DELTA_API_SECRET: z.string().default(''),
    TELEGRAM_BOT_TOKEN: z.string().default(''),
    TELEGRAM_CHAT_ID: z.string().default(''),

    UNDERLYING: z.string(),
    CANDLE_SYMBOL: z.string(),
    TIMEFRAME: z.enum(['1m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '1d']),

    EMA_FAST: int,
    EMA_SLOW: int,
    WARMUP_CANDLES: int,

    MIN_RR: num,
    TP_PCT: num,
    SL_PCT: num,
    MAX_STRIKE_STEPS: int,
    CONTRACTS: int,
    MAX_BID_ASK_PCT: num,
    MIN_OI: num,
    PRICE_SOURCE: z.enum(['mid', 'mark', 'bidask']),

    EXPIRY_MIN_HOURS: num,
    EXPIRY_TIME_UTC: z.string().regex(/^\d{2}:\d{2}$/),
    EXPIRY_EXIT_MINUTES: num,
    ROLL_ON_EXPIRY: bool,

    ORDER_TYPE: z.enum(['limit_ioc', 'market']),
    ORDER_SLIPPAGE_PCT: num,
    ORDER_RETRIES: int,
    TP_POLL_SEC: num,
    CANDLE_CLOSE_DELAY_SEC: num,
    RECONCILE_ON_START: bool,

    STATE_FILE: z.string(),
    PAPER_START_BALANCE: num,
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']),

    BT_DAYS: num,
    BT_IV: num,
    BT_STRIKE_STEP: num,
    BT_DTE_DAYS: num,
    BT_HALF_SPREAD_PCT: num,
    BT_CONTRACT_VALUE: num,

    ST_TIMEFRAME: z.enum(['15m', '30m', '1h', '2h', '4h']),
    ST_ATR_PERIOD: int,
    ST_FACTOR: num,
    ST_WARMUP_CANDLES: int,
    ST_FUTURE_SYMBOL: z.string(),
    ST_CONTRACTS: int,
    ST_STRIKE_STEPS: int,
    ST_MIN_MINUTES_TO_EXPIRY: num,
    ST_ROLL_MINUTES: num,
    ST_ROLL: bool,
    ST_POLL_SEC: num,
    ST_STATE_FILE: z.string(),
    ST_EXCHANGE_STOP: bool,
    ST_EXCHANGE_STOP_BUFFER_PCT: num,
    ST_EXCHANGE_STOP_TRIGGER: z.enum(['mark_price', 'last_traded_price', 'spot_price']),
    ST_TG_HOURLY_STATUS: bool,

    ST_BT_IV: num,
    ST_BT_STRIKE_STEP: num,
    ST_BT_HALF_SPREAD_PCT: num,
    ST_BT_FUT_FEE_PCT: num,
    ST_BT_OPT_FEE_PCT: num,
  })
  .refine((c) => c.EMA_FAST < c.EMA_SLOW, { message: 'EMA_FAST must be smaller than EMA_SLOW' })
  .refine((c) => c.TP_PCT > 0 && c.TP_PCT <= 1, { message: 'TP_PCT must be in (0, 1]' })
  .refine((c) => c.SL_PCT >= 0 && c.SL_PCT < 1, { message: 'SL_PCT must be in [0, 1)' })
  .refine((c) => c.MIN_RR > 0, { message: 'MIN_RR must be > 0' })
  .refine((c) => c.WARMUP_CANDLES >= c.EMA_SLOW * 3, {
    message: 'WARMUP_CANDLES should be at least 3x EMA_SLOW',
  })
  .refine((c) => c.ST_WARMUP_CANDLES >= c.ST_ATR_PERIOD * 10, {
    message: 'ST_WARMUP_CANDLES should be at least 10x ST_ATR_PERIOD (ATR smoothing needs history)',
  })
  .refine((c) => c.ST_STRIKE_STEPS >= 0 && c.ST_FACTOR > 0, { message: 'ST_STRIKE_STEPS >= 0 and ST_FACTOR > 0' })
  .refine((c) => c.ST_EXCHANGE_STOP_BUFFER_PCT >= 0 && c.ST_EXCHANGE_STOP_BUFFER_PCT < 0.05, {
    message: 'ST_EXCHANGE_STOP_BUFFER_PCT must be in [0, 0.05)',
  })
  .refine((c) => c.ST_ROLL_MINUTES < c.ST_MIN_MINUTES_TO_EXPIRY, {
    message: 'ST_ROLL_MINUTES must be smaller than ST_MIN_MINUTES_TO_EXPIRY',
  });

// Strip inline "# comments" and blank values so .env lines like `X=1   # note` work.
function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const cleaned = v.replace(/\s+#.*$/, '').trim();
    if (cleaned !== '') out[k] = cleaned;
  }
  return out;
}

function load() {
  const parsed = schema.safeParse({ ...settings, ...cleanEnv(process.env) });
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || 'config'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid configuration (src/config/settings.ts or .env):\n${issues}`);
  }
  const c = parsed.data;
  return {
    ...c,
    deltaBaseUrl: (c.DELTA_BASE_URL || DELTA_URLS[c.DELTA_ENV]).replace(/\/$/, ''),
    hasApiKeys: c.DELTA_API_KEY.length > 0 && c.DELTA_API_SECRET.length > 0,
  };
}

export type Config = ReturnType<typeof load>;
export const config: Config = load();
