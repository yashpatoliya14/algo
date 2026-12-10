// Config = src/config/settings.ts (tuning, in git) + .env (LOTS, Telegram, Delta API keys).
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
    TELEGRAM_ADMIN_ID: z.string().default(''),
    TG_MAX_LOTS: int.min(1),

    UNDERLYING: z.string(),
    EXPIRY_TIME_UTC: z.string().regex(/^\d{2}:\d{2}$/),
    MAX_BID_ASK_PCT: num,
    MIN_OI: num,

    ORDER_TYPE: z.enum(['limit_ioc', 'market']),
    ORDER_SLIPPAGE_PCT: num,
    ORDER_RETRIES: int,
    CANDLE_CLOSE_DELAY_SEC: num,
    RECONCILE_ON_START: bool,

    PAPER_START_BALANCE: num,
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']),

    BT_DAYS: num,
    BT_CONTRACT_VALUE: num,

    ST_TIMEFRAME: z.enum(['15m', '30m', '1h', '2h', '4h']),
    ST_ATR_PERIOD: int,
    ST_FACTOR: num,
    ST_WARMUP_CANDLES: int,
    ST_ENTER_ON_START: bool,
    ST_FUTURE_SYMBOL: z.string(),
    ST_CONTRACTS: int,
    ST_STRIKE_STEPS: int,
    ST_STOP_BUFFER_POINTS: num.min(0),
    ST_MIN_MINUTES_TO_EXPIRY: num,
    ST_ROLL_MINUTES: num,
    ST_ROLL: bool,
    ST_ROLL_SAME_STRIKE: bool,
    ST_POLL_SEC: num,
    ST_STATE_FILE: z.string(),
    ST_EXCHANGE_STOP: bool,
    ST_EXCHANGE_STOP_BUFFER_PCT: num,
    ST_EXCHANGE_STOP_TRIGGER: z.enum(['mark_price', 'last_traded_price', 'spot_price']),
    TG_STATUS_EVERY_HOURS: int.min(0),
    TG_OPEN_SUBSCRIBE: bool,
    TG_SUBSCRIBERS_FILE: z.string(),

    ST_BT_IV: num,
    ST_BT_STRIKE_STEP: num,
    ST_BT_HALF_SPREAD_PCT: num,
    ST_BT_FUT_FEE_PCT: num,
    ST_BT_OPT_FEE_PCT: num,
  })
  .refine((c) => c.ST_WARMUP_CANDLES >= c.ST_ATR_PERIOD * 10, {
    message: 'ST_WARMUP_CANDLES should be at least 10x ST_ATR_PERIOD (ATR smoothing needs history)',
  })
  .refine((c) => c.ST_CONTRACTS >= 1, { message: 'LOTS (ST_CONTRACTS) must be a whole number >= 1' })
  .refine((c) => c.ST_STRIKE_STEPS >= 0 && c.ST_FACTOR > 0,{ message: 'ST_STRIKE_STEPS >= 0 and ST_FACTOR > 0' })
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
  const env = cleanEnv(process.env);
  // LOTS in .env = trade size (1 lot = 1 BTCUSD contract = 0.001 BTC); same as ST_CONTRACTS.
  if (env.LOTS !== undefined) env.ST_CONTRACTS = env.LOTS;
  const parsed = schema.safeParse({ ...settings, ...env });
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
    /** Who may control the bot from Telegram: only TELEGRAM_ADMIN_ID (empty = nobody; messages still go out). */
    telegramAdminIds: c.TELEGRAM_ADMIN_ID
      .split(',')
      .map((x) => x.trim())
      .filter((x) => /^\d+$/.test(x)),
  };
}

export type Config = ReturnType<typeof load>;
export const config: Config = load();
