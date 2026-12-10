# Supertrend + EMA Cross → Future + Short 0DTE Option Bot (Delta Exchange)

On every closed **15m candle** the bot checks the **EMA 9 / EMA 15** crossover of the BTCUSD perpetual, and takes it only in the direction of the **1h Supertrend (10, 3)**:

| Signal | Action |
|---|---|
| EMA 9 crosses **above** EMA 15 (15m) while the 1h Supertrend is **UP** (BUY) | **Buy the future** and **sell the ATM call** of the nearest daily expiry |
| EMA 9 crosses **below** EMA 15 (15m) while the 1h Supertrend is **DOWN** (SELL) | **Sell the future** and **sell the ATM put** of the nearest daily expiry |
| EMA cross against the Supertrend, or a Supertrend flip alone | Nothing |
| Opposite signal while a position is open | Close the open position, then open the new one |
| Open P&L reaches **50% of the max profit** at expiry (`ST_TAKE_PROFIT_PCT`) | Close everything and stay flat until the next signal |
| Price reaches the **break-even** of the combined payoff | Close everything and stay flat until the next signal |
| 10 min before the option expires | Buy it back, sell the next expiry's option, move the stop to the new break-even |

Max profit = the best P&L of future + short option at expiry: `(strike − entry) + premium` for LONG, `(entry − strike) + premium` for SHORT (≈ the premium for an ATM option), plus any P&L already booked by rolls.

A stop-market order also rests **on Delta** a little beyond the break-even, so the future is protected even when the bot or VPS is down.
Telegram gets a start message, every open and close, a status report every 2 hours, and alerts. See [PLAN-SUPERTREND.md](PLAN-SUPERTREND.md) for the full design, payoff maths and backtest results.

## Setup

```bash
npm install
cp .env.example .env      # then add API keys, Telegram token/chat ID, MODE
```

### Configuration

| Where | What |
|---|---|
| `.env` (git-ignored) | Secrets, run mode and size: `MODE`, `DELTA_ENV`, `DELTA_API_KEY`, `DELTA_API_SECRET`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `LOTS` (1 lot = 0.001 BTC) |
| [src/config/settings.ts](src/config/settings.ts) (in git) | Every strategy setting, with a comment on each: Supertrend, EMA cross (`ST_EMA_FAST`, `ST_EMA_SLOW`, `ST_ENTRY_TIMEFRAME`), take-profit (`ST_TAKE_PROFIT_PCT`), strikes, size, stops, rolls, Telegram status interval (`TG_STATUS_EVERY_HOURS`), backtest |

Both are checked together at startup (zod); a bad value stops the bot with a clear message.
To change a setting for one run only, set an environment variable with the same name, e.g. `ST_CONTRACTS=2 npm start`.
On the VPS, change settings by committing `settings.ts` and deploying: `deploy.sh` resets the code to git, so a direct edit there would be lost.

## Commands

| Command | What it does | Places orders? |
|---|---|---|
| `npm test` | Unit tests (strategy, EMA/Supertrend signal, payoff, stops, take-profit, rolls, Telegram) | No |
| `npm run typecheck` | TypeScript check | No |
| `npm run test:connection` | **Health check:** config, Delta API, clock, candles + Supertrend, option chain + dry-run trades, API keys | No |
| `npm run test:telegram` | Checks the bot token, finds your chat ID if missing, sends one test message | No |
| `npm run test:stop-order` | **Testnet only** (`DELTA_ENV=testnet MODE=live`): places, reads, edits and cancels the exchange stop | Testnet only |
| `npm run backtest` | Backtests the current rules against a proposed version (option harvest, stricter entries, trend exit, stop buffer, daily stop limit) and each of its rules alone, for the whole period and **by year**; writes `data/supertrend-backtest-trades.csv` and `…-my-version.csv`. `BT_FROM=2025-01-01 npm run backtest` = from 1 Jan 2025 to now | No |
| `npm run backtest:binance` | 3 years of Binance BTCUSDT candles (no API key; cached in `data/binance/`). Compares **A** directional option selling (1h Supertrend down → sell ATM monthly call, up → put; take-profit at 70% of the premium, stop at 2× the premium, roll with 15 days left) with **B** this bot's rules: trades, win rate, P&L by year and by month for 0.1 BTC a trade. Options are Black-Scholes at IV = 30-day realized vol. `BT_YEARS`, `BT_SIZE_BTC`, `OS_TP`, `OS_SL`, `OS_ROLL_DAYS`, `OS_IV_MULT` change it | No |
| `npm run backtest:delta` | The same two strategies on Delta Exchange India `BTCUSD` candles (public API, no key; cached in `data/delta/`), **2 years** by default (`BT_YEARS=3 npm run backtest:delta` for 3). If Delta has less history, it says where the data starts | No |
| `npm start` | Runs the bot (`MODE` from `.env`; paper = simulated fills on real quotes) | Only in `MODE=live` |

A safe paper trial on your PC that doesn't touch the real state file:

```bash
ST_STATE_FILE=data/trial-state.json npm start      # Ctrl+C to stop; delete data/trial-* afterwards
```

### What `test:connection` checks

1. **Config**: settings and `.env` are valid, which URL, mode and keys are in use.
2. **Public API**: Delta is reachable, the latency, and **clock skew**. Signed requests fail if your PC clock is more than about 5s off.
3. **Candles + signal**: the last closed 1h candle, the Supertrend line, trend and recent flips; the 15m EMA 9/15, recent crosses, and whether there is a signal now.
4. **Option chain**: the nearest expiry and a **dry run** of both trades: the option it would sell, the break-even stop and the Delta stop.
5. **Auth** (only when API keys are set): wallet balances and open positions. If something fails it shows a hint, such as IP not whitelisted, wrong environment or clock skew.
6. **Storage**: the `data/` folder is writable.

## Going live, step by step

1. `npm run test:connection` with no keys. Public checks should pass.
2. Create an API key on Delta (India). Give it Read Data plus Trading permissions and whitelist your IP. Put it in `.env` and run `test:connection` again. Section 5 should pass.
   - Testnet keys only work with `DELTA_ENV=testnet`. Production keys only work with `DELTA_ENV=production`.
3. On testnet, run `npm run test:stop-order` once to confirm Delta accepts the exchange stop.
4. Run `MODE=paper` with `npm start` for a few weeks. It uses real quotes with simulated fills. Trades are saved to `data/supertrend-state.json`.
5. Set `MODE=live`, keep `ST_CONTRACTS: 1`, and start the bot.

## Deploying to a VPS (GitHub Actions + pm2)

On every push to `main`, [.github/workflows/deploy.yml](.github/workflows/deploy.yml) does two things:
1. Runs the type check and tests on GitHub.
2. Connects to the VPS over SSH and runs [deploy.sh](deploy.sh).

`deploy.sh` then:
1. Pulls `main`.
2. Runs `npm ci`, the type check and the tests.
3. Runs the read-only connection test.
4. Restarts the bot with pm2 ([ecosystem.config.cjs](ecosystem.config.cjs), app name `supertrend-bot`).
5. Checks that the bot is online. If any step fails, it **rolls back** to the previous commit.

`.env` and `data/` are never touched.

Required repository secrets: `VPS_HOST`, `VPS_USERNAME`, `VPS_PORT`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`.
Optional repository **variable**: `VPS_APP_DIR`, the folder of the clone on the VPS. The default is `~/algo`.

### Run 24/7 on the VPS with pm2 (one-time setup)

As the same user as `VPS_USERNAME` (not root):

```bash
# 1. Node 20 + pm2 (skip what is already installed: node -v, pm2 -v)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs git
sudo npm install -g pm2

# 2. Code + secrets
git clone https://github.com/yashpatoliya14/algo.git ~/algo
cd ~/algo
cp .env.example .env && nano .env      # MODE=paper first, API keys, Telegram token + chat ID
chmod 600 .env
npm ci

# 3. Checks (none of these place orders)
npm test
npm run test:connection                # add the VPS IP to the Delta API key whitelist if section 5 fails
npm run test:telegram                  # a test message should arrive in Telegram

# 4. Start under pm2 (auto-restart on crash)
pm2 start ecosystem.config.cjs         # app name: supertrend-bot
pm2 save                               # remember the running apps

# 5. Start again after a VPS reboot
pm2 startup                            # prints a sudo command — copy and run it
pm2 save

# 6. Keep logs small
pm2 install pm2-logrotate
```

Day to day:

| Command | What it does |
|---|---|
| `pm2 status` | Is `supertrend-bot` online, how many restarts |
| `pm2 logs supertrend-bot` | Live log (Ctrl+C to leave) |
| `pm2 logs supertrend-bot --lines 200 --nostream` | Last 200 lines |
| `pm2 restart supertrend-bot` | Restart (e.g. after editing `.env`); open positions are restored |
| `pm2 stop supertrend-bot` | Stop the bot; the stop order on Delta stays |
| `touch ~/algo/KILL_SWITCH` / `rm ~/algo/KILL_SWITCH` | Block / allow new entries (exits keep working) |
| `cat ~/algo/data/supertrend-state.json` | Open position and closed trades |
| `FORCE_RESTART=1 bash deploy.sh` | Redeploy the current commit by hand |

After this, every push to `main` deploys by itself (above). Switch to real money only after weeks of paper:
set `MODE=live` in `.env`, run `npm run test:connection`, then `pm2 restart supertrend-bot --update-env`.

⚠ Never also run `npm start` by hand on the VPS while pm2 runs the bot: two bots would trade the same account.

## Safety features

- **Leg order:** on entry the future is opened first, then the option is sold, so the short option is never uncovered. If the option sell fails, the future is closed again. On exit the option is bought back first, then the future is closed (reduce-only).
- **Stop on Delta:** a stop-market order for the future rests on the exchange (`ST_EXCHANGE_STOP`), moved on every roll.
- **Price-protected orders:** `limit_ioc` orders at ask/bid ± `ORDER_SLIPPAGE_PCT`. Unfilled size is retried with wider slippage.
- **Reconcile on start:** the saved state is compared with the positions on Delta. If they don't match, the bot halts (no trading) and alerts.
  ⚠ Do not hold other manual BTCUSD or BTC option positions on this account. The bot would see them as a mismatch.
- **Kill switch:** create an empty file named `KILL_SWITCH` in the project folder to block new entries. Exits keep working.
- **Telegram:** formatted messages on start, open and close, a status report every 2 hours, and alerts when something needs you. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
  Anyone else who opens the bot and presses **Start** is subscribed automatically and gets the same messages; `/stop` unsubscribes (saved in `data/telegram-subscribers.json`). Set `TG_OPEN_SUBSCRIBE: false` in `src/config/settings.ts` to limit messages to `TELEGRAM_CHAT_ID`.

## Project layout

```
src/
  index.ts         entry point (npm start)
  config/          settings.ts (tuning) + .env (secrets) → validated config (zod)
  broker/          IBroker interface, DeltaBroker (live), PaperBroker (simulated fills), factory
  data/            closed-candle fetcher
  indicators/      ATR + Supertrend, EMA
  strategy/        supertrendSignal (flip, EMA cross, entry rule), coveredBuilder (0DTE option pick), payoff (expiry payoff, break-even, max profit / take-profit)
  engine/          OrderExecutor (leg ordering), CoveredPositionManager (positions, stops, rolls),
                   SupertrendScheduler (15m candle job + 10 s monitor)
  store/           JSON state persistence
  backtest/        Black-Scholes, Supertrend backtest engine and runner
  scripts/         testConnection, testStopOrder
tests/             vitest unit tests
```

## Notes

- Run only **one** bot per Delta account (or use sub-accounts).
- Delta prices are per 1 BTC. One BTCUSD future contract and one BTC option contract on Delta India are each 0.001 BTC, so P&L in $ = price change × 0.001 × contracts.
- The backtest prices options with Black-Scholes at a constant IV, because historical option quotes aren't available from the public API. Treat its results as approximate.
