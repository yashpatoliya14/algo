import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');
const num = (def: number) => z.coerce.number().default(def);
const int = (def: number) => z.coerce.number().int().default(def);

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

    UNDERLYING: z.string().default('BTC'),
    CANDLE_SYMBOL: z.string().default('BTCUSD'),
    TIMEFRAME: z.enum(['1m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '1d']).default('4h'),

    EMA_FAST: int(9),
    EMA_SLOW: int(15),
    WARMUP_CANDLES: int(150),

    MIN_RR: num(1.0),
    TP_PCT: num(0.7),
    SL_PCT: num(0),
    MAX_STRIKE_STEPS: int(8),
    CONTRACTS: int(1),
    MAX_BID_ASK_PCT: num(0.25),
    MIN_OI: num(0),
    PRICE_SOURCE: z.enum(['mid', 'mark', 'bidask']).default('mid'),

    EXPIRY_MIN_HOURS: num(48),
    EXPIRY_TIME_UTC: z.string().regex(/^\d{2}:\d{2}$/).default('12:00'),
    EXPIRY_EXIT_MINUTES: num(60),
    ROLL_ON_EXPIRY: bool,

    ORDER_TYPE: z.enum(['limit_ioc', 'market']).default('limit_ioc'),
    ORDER_SLIPPAGE_PCT: num(0.03),
    ORDER_RETRIES: int(2),
    TP_POLL_SEC: num(20),
    CANDLE_CLOSE_DELAY_SEC: num(15),
    RECONCILE_ON_START: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),

    STATE_FILE: z.string().default('data/state.json'),
    PAPER_START_BALANCE: num(10000),
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),

    TELEGRAM_BOT_TOKEN: z.string().default(''),
    TELEGRAM_CHAT_ID: z.string().default(''),

    BT_DAYS: num(365),
    BT_IV: num(0.55),
    BT_STRIKE_STEP: num(500),
    BT_DTE_DAYS: num(7),
    BT_HALF_SPREAD_PCT: num(0.02),
    BT_CONTRACT_VALUE: num(0.001),
  })
  .refine((c) => c.EMA_FAST < c.EMA_SLOW, { message: 'EMA_FAST must be smaller than EMA_SLOW' })
  .refine((c) => c.TP_PCT > 0 && c.TP_PCT <= 1, { message: 'TP_PCT must be in (0, 1]' })
  .refine((c) => c.SL_PCT >= 0 && c.SL_PCT < 1, { message: 'SL_PCT must be in [0, 1)' })
  .refine((c) => c.MIN_RR > 0, { message: 'MIN_RR must be > 0' })
  .refine((c) => c.WARMUP_CANDLES >= c.EMA_SLOW * 3, {
    message: 'WARMUP_CANDLES should be at least 3x EMA_SLOW',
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
  const parsed = schema.safeParse(cleanEnv(process.env));
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || 'config'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid configuration (.env):\n${issues}`);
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
