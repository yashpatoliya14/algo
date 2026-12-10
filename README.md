# 4H Supertrend → Covered Call / Covered Put Bot (Delta Exchange)

On every closed **4H candle** the bot checks the Supertrend (10, 3) of the BTCUSD perpetual:

| Signal | Action |
|---|---|
| Supertrend **bullish** (flips UP) | **Buy the future** + **sell the ATM call** of the nearest daily expiry, same lots (covered call) |
| Supertrend **bearish** (flips DOWN) | **Sell the future** + **sell the ATM put** of the nearest daily expiry, same lots (covered put) |
| Bot starts while flat | Opens right away in the **current** Supertrend direction (`ST_ENTER_ON_START`), unless a trade in this trend was already stopped out |
| Opposite flip while a position is open | Close the open position, then open the new one |
| Price reaches the **stop-loss** = break-even of the combined payoff **− 100 points** (long) / **+ 100 points** (short) | Close everything and stay flat until the next flip |
| 10 min before the option expires | Buy it back, sell the next day's ATM option, move the stop to the new break-even ± 100 |

Lots come from `LOTS` in `.env` (1 lot = 0.001 BTC); the option lots always match the future.
A stop-market order also rests **on Delta** a little beyond the bot's stop, so the future is protected even when the bot or VPS is down. It is cancelled whenever the trade closes, and at every start the bot cancels any of its own stop orders left on Delta (stop orders you placed by hand are not touched).
Telegram gets a start message, every open and close, a status report every 4 hours, and alerts.

## Telegram control (owner only)

Only the Telegram user in `TELEGRAM_ADMIN_ID` (`.env`) can control the bot. Everyone else who presses Start on the bot only receives the messages; their commands and button presses are refused (checked by user, so this also holds in groups).

Send `/panel` (or `/start`) to the bot to get the control panel:

| Button / command | What it does |
|---|---|
| ▶️ **Start** | Asks to confirm, then resumes trading and **opens right away in the current Supertrend direction** (covered call if UP, covered put if DOWN), even if this trend was already traded |
| ⏹ **Stop** | Asks to confirm, then closes the open position (option, future, and the stop order on Delta) and opens nothing more, not even on a flip, until Start. Stays stopped across restarts |
| ➖ / ➕ then ✅ **Apply** | Changes the lots (1 to `TG_MAX_LOTS`): written to `LOTS` in `.env` and the open position is resized at once |
| `/lots N` | Same, in one message |
| 📊 **Status** / `/status` | Status report, sent only to you |

Start, Stop and lots changes are announced to every subscriber.

## Backtest (`npm run backtest`)

Delta BTCUSD 4H candles, 7 Nov 2024 → 10 Dec 2026 (763 days, BTC 76,094 → 47,228, −38%). P&L in **points** = USD per 1 BTC of position; with `LOTS=1` (0.001 BTC) divide by 1,000 for dollars.

| | |
|---|---|
| Net P&L | **+210,092 pts** ($210 at LOTS=1) |
| Trades | 111 (4.4 a month), 41% won |
| Avg win / avg loss | +5,387 / −580 pts |
| Profit factor | 6.57 |
| Max drawdown | 6,632 pts |
| Premium collected / fees | 626,682 / 41,165 pts |
| Profitable months | 21 of 26 |

The edge is the option premium: the future alone on the same signals lost 5,343 pts. Delta has no historical option prices, so options are Black-Scholes priced at a constant **60% IV** with ±1% bid/ask. That assumption drives the result:

| Change | P&L pts | Max DD |
|---|---|---|
| IV 80% | +437,993 | 4,591 |
| IV 50% | +81,555 | 11,200 |
| IV = realized vol (46%) | +59,620 | 12,047 |
| IV 40% | +16,120 | 12,572 |
| ±5% option bid/ask | +161,736 | 7,412 |
| IV = realized **and** ±5% bid/ask | +36,765 | 13,991 |
| SL buffer 0 / 200 / 500 pts | +184,547 / +219,325 / +228,063 | 7,374 / 7,387 / 7,242 |
| No SL (flip exit only) | +253,957 | 15,124 |
| 1H Supertrend instead of 4H | +153,431 | 12,142 |

Every trade is written to `data/supertrend-backtest-trades.csv`. Funding on the perpetual is not included.

## Setup

```bash
npm install
cp .env.example .env      # then add LOTS, Telegram token/chat ID, Delta API keys
```

### Configuration

| Where | What |
|---|---|
| `.env` (git-ignored) | `LOTS` (1 lot = 0.001 BTC), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_ADMIN_ID` (owner), `DELTA_API_KEY`, `DELTA_API_SECRET` only |
| [src/config/settings.ts](src/config/settings.ts) (in git) | `MODE` (paper/live), `DELTA_ENV` and every strategy setting, with a comment on each: Supertrend, strikes, size, stops, rolls, Telegram status interval (`TG_STATUS_EVERY_HOURS`), backtest |

Any setting can also be put in `.env` under the same name (e.g. `MODE=live`); `.env` wins. Both are checked together at startup (zod); a bad value stops the bot with a clear message.
To change a setting for one run only, set an environment variable with the same name, e.g. `ST_CONTRACTS=2 npm start`.
On the VPS, change settings by committing `settings.ts` and deploying: `deploy.sh` resets the code to git, so a direct edit there would be lost.

## Commands

| Command | What it does | Places orders? |
|---|---|---|
| `npm test` | Unit tests (strategy, payoff, stops, rolls, start-up entry, Telegram) | No |
| `npm run typecheck` | TypeScript check | No |
| `npm run test:connection` | **Health check:** config, Delta API, clock, candles + Supertrend, option chain + dry-run trades, API keys | No |
| `npm run test:telegram` | Checks the bot token, finds your chat ID if missing, sends one test message | No |
| `npm run test:stop-order` | **Testnet only** (`DELTA_ENV=testnet MODE=live`): places, reads, edits and cancels the exchange stop | Testnet only |
| `npm run backtest` | Backtests the strategy and compares variants; writes `data/supertrend-backtest-trades.csv` | No |
| `npm run reset:state` | Clears the stored trades and position (moved to `data/archive/`). Refuses while a position is open in the state or on Delta. Stop the bot first | No |
| `npm start` | Runs the bot (`MODE` from settings.ts or `.env`; paper = simulated fills on real quotes) | Only in `MODE=live` |

A safe paper trial on your PC that doesn't touch the real state file:

```bash
ST_STATE_FILE=data/trial-state.json npm start      # Ctrl+C to stop; delete data/trial-* afterwards
```

### What `test:connection` checks

1. **Config**: settings and `.env` are valid, which URL, mode and keys are in use.
2. **Public API**: Delta is reachable, the latency, and **clock skew**. Signed requests fail if your PC clock is more than about 5s off.
3. **Candles + Supertrend**: the last closed 4H candle, the Supertrend line, the trend, and recent flips.
4. **Option chain**: the nearest expiry and a **dry run** of both trades: the option it would sell, the stop (break-even ± 100) and the Delta stop.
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
cp .env.example .env && nano .env      # LOTS, Telegram token + chat ID, Delta API keys (add MODE=live only when ready)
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
- **Telegram:** formatted messages on start, open and close, a status report every 4 hours, and alerts when something needs you. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
  Anyone else who opens the bot and presses **Start** is subscribed automatically and gets the same messages; `/stop` unsubscribes (saved in `data/telegram-subscribers.json`). Set `TG_OPEN_SUBSCRIBE: false` in `src/config/settings.ts` to limit messages to `TELEGRAM_CHAT_ID`.

## Project layout

```
src/
  index.ts         entry point (npm start)
  config/          settings.ts (tuning) + .env (secrets) → validated config (zod)
  broker/          IBroker interface, DeltaBroker (live), PaperBroker (simulated fills), factory
  data/            closed-candle fetcher
  indicators/      ATR + Supertrend
  strategy/        supertrendSignal (flip), coveredBuilder (0DTE option pick), payoff (expiry payoff + break-even)
  engine/          OrderExecutor (leg ordering), CoveredPositionManager (positions, stops, rolls),
                   SupertrendScheduler (4H candle job + 10 s monitor)
  store/           JSON state persistence
  backtest/        Black-Scholes, Supertrend backtest engine and runner
  scripts/         testConnection, testStopOrder
tests/             vitest unit tests
```

## Notes

- Run only **one** bot per Delta account (or use sub-accounts).
- Delta prices are per 1 BTC. One BTCUSD future contract and one BTC option contract on Delta India are each 0.001 BTC, so P&L in $ = price change × 0.001 × contracts.
- The backtest prices options with Black-Scholes at a constant IV, because historical option quotes aren't available from the public API. Treat its results as approximate.
