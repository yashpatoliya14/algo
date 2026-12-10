// Config = src/config/settings.ts (tuning, in git) + .env (assets on/off, lots, Telegram, Delta API keys).
// An environment variable with a setting's name overrides it for that run; a per-asset setting takes the
// asset as prefix (XAUT_ST_STOP_BUFFER_POINTS=3). TRADE_<ASSET> and LOTS_<ASSET> switch an asset and size it.
import 'dotenv/config';
import { z } from 'zod';
import { assets, settings } from './settings';

// Accepts true/false from settings.ts and "true"/"false" from an env override.
const bool = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());
const num = z.coerce.number();
const int = z.coerce.number().int();

const DELTA_URLS = {
  production: 'https://api.india.delta.exchange',
  testnet: 'https://cdn-ind.testnet.deltaex.org',
} as const;

export const ASSET_NAMES = Object.keys(assets) as AssetName[];
export type AssetName = keyof typeof assets;
const BADGES: Record<AssetName, string> = { BTC: '₿ BTC', XAUT: '🥇 XAUT' };

const baseSchema = z
  .object({
    MODE: z.enum(['paper', 'live']).default('paper'),

    DELTA_ENV: z.enum(['production', 'testnet']).default('production'),
    DELTA_BASE_URL: z.string().optional(),
    DELTA_API_KEY: z.string().default(''),
    DELTA_API_SECRET: z.string().default(''),
    TELEGRAM_BOT_TOKEN: z.string().default(''),
    TELEGRAM_CHAT_ID: z.string().default(''),
    TELEGRAM_ADMIN_ID: z.string().default(''),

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

    ST_TIMEFRAME: z.enum(['15m', '30m', '1h', '2h', '4h']),
    ST_ATR_PERIOD: int,
    ST_FACTOR: num,
    ST_WARMUP_CANDLES: int,
    ST_ENTER_ON_START: bool,
    ST_STRIKE_STEPS: int,
    ST_MIN_MINUTES_TO_EXPIRY: num,
    ST_ROLL_MINUTES: num,
    ST_ROLL: bool,
    ST_ROLL_SAME_STRIKE: bool,
    ST_POLL_SEC: num,
    ST_EXCHANGE_STOP: bool,
    ST_EXCHANGE_STOP_BUFFER_PCT: num,
    ST_EXCHANGE_STOP_TRIGGER: z.enum(['mark_price', 'last_traded_price', 'spot_price']),
    TG_STATUS_EVERY_HOURS: int.min(0),
    TG_OPEN_SUBSCRIBE: bool,
    TG_SUBSCRIBERS_FILE: z.string(),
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

const assetSchema = z.object({
  TRADE: bool,
  LOTS: int.min(1, { message: 'lots must be a whole number >= 1' }),
  ST_FUTURE_SYMBOL: z.string(),
  UNDERLYING: z.string(),
  EXPIRY_TIME_UTC: z.string().regex(/^\d{2}:\d{2}$/),
  ST_STOP_BUFFER_POINTS: num.min(0),
  ST_STATE_FILE: z.string(),
  TG_MAX_LOTS: int.min(1),
  BT_CONTRACT_VALUE: num,
  ST_BT_IV: num,
  ST_BT_STRIKE_STEP: num,
  ST_BT_HALF_SPREAD_PCT: num,
  ST_BT_FUT_FEE_PCT: num,
  ST_BT_OPT_FEE_PCT: num,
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

function fail(where: string, error: z.ZodError): never {
  const issues = error.issues.map((i) => `  - ${where}${i.path.join('.') || 'config'}: ${i.message}`).join('\n');
  throw new Error(`Invalid configuration (src/config/settings.ts or .env):\n${issues}`);
}

function loadBase(env: Record<string, string>) {
  const parsed = baseSchema.safeParse({ ...settings, ...env });
  if (!parsed.success) fail('', parsed.error);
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

export type BaseConfig = ReturnType<typeof loadBase>;

function loadAsset(base: BaseConfig, name: AssetName, env: Record<string, string>) {
  const overrides: Record<string, string> = {};
  for (const key of Object.keys(assets[name])) {
    const v = env[`${name}_${key}`];
    if (v !== undefined) overrides[key] = v;
  }
  // .env: TRADE_BTC / LOTS_BTC (LOTS= alone is the old BTC-only setting).
  if (name === 'BTC' && env.LOTS !== undefined) overrides.LOTS = env.LOTS;
  if (env[`TRADE_${name}`] !== undefined) overrides.TRADE = env[`TRADE_${name}`]!;
  if (env[`LOTS_${name}`] !== undefined) overrides.LOTS = env[`LOTS_${name}`]!;
  const parsed = assetSchema.safeParse({ ...assets[name], ...overrides });
  if (!parsed.success) fail(`${name}.`, parsed.error);
  const { TRADE, LOTS, ...a } = parsed.data;
  return {
    ...base,
    ...a,
    ASSET: name,
    /** Tag on this asset's Telegram messages. */
    badge: BADGES[name],
    /** On in .env (TRADE_<ASSET>=true). */
    enabled: TRADE,
    /** Lots of the future (the option lots match it): LOTS_<ASSET> in .env, changed from Telegram. */
    ST_CONTRACTS: LOTS,
    /** The .env key that holds this asset's lots. */
    lotsEnvKey: `LOTS_${name}`,
  };
}

/** One asset's configuration: the shared settings + that asset's symbols, stop buffer, lots and state file. */
export type Config = ReturnType<typeof loadAsset>;

const env = cleanEnv(process.env);
/** Shared settings (no asset). */
export const baseConfig: BaseConfig = loadBase(env);
/** Every asset's configuration, switched on or not. Each is its own object (lots can change at runtime). */
export const assetConfigs: Record<AssetName, Config> = Object.fromEntries(
  ASSET_NAMES.map((n) => [n, loadAsset(baseConfig, n, env)]),
) as Record<AssetName, Config>;
/** The assets switched on in .env (TRADE_BTC / TRADE_XAUT), in settings order. */
export const enabledConfigs: Config[] = ASSET_NAMES.map((n) => assetConfigs[n]).filter((c) => c.enabled);

/** Config of an asset named on the command line (npm run backtest -- XAUT); BTC when none is given. */
export function configFromArgs(argv = process.argv.slice(2)): Config {
  const arg = argv.find((a) => !a.startsWith('-'))?.toUpperCase();
  if (!arg) return assetConfigs.BTC;
  if (!(arg in assetConfigs)) throw new Error(`Unknown asset "${arg}". Use one of: ${ASSET_NAMES.join(', ')}`);
  return assetConfigs[arg as AssetName];
}
