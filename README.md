# 4H Supertrend → Covered Call / Covered Put Bot (Delta Exchange): BTC and gold (XAUT)

The same strategy runs on **BTC** (BTCUSD perpetual + BTC daily options) and on **gold** (XAUTUSD perpetual + XAUT daily options). Each asset is switched on or off in `.env` and has its own lots:

```ini
TRADE_BTC=true     # trade BTC?
LOTS_BTC=1         # 1 lot = 0.001 BTC (~$80)
TRADE_XAUT=true    # trade gold?
LOTS_XAUT=1        # 1 lot = 0.001 XAUT = 0.001 oz of gold (~$4)
```

Each asset runs on its own: own position, stop, Delta stop order, state file (`data/supertrend-state.json` for BTC, `data/supertrend-xaut-state.json` for XAUT) and Telegram controls. Every Telegram message starts with ₿ BTC or 🥇 XAUT.

On every closed **4H candle** the bot checks the Supertrend (10, 3) of each asset's perpetual:

| Signal | Action |
|---|---|
| Supertrend **bullish** (flips UP) | **Buy the future** + **sell the ATM call** of the nearest daily expiry, same lots (covered call) |
| Supertrend **bearish** (flips DOWN) | **Sell the future** + **sell the ATM put** of the nearest daily expiry, same lots (covered put) |
| Bot starts while flat | Opens right away in the **current** Supertrend direction (`ST_ENTER_ON_START`), unless a trade in this trend was already stopped out |
| Opposite flip while a position is open | Close the open position, then open the new one |
| Price reaches the **stop-loss** = break-even of the combined payoff **− buffer** (long) / **+ buffer** (short) | Close everything and stay flat until the next flip |
| 10 min before the option expires | Buy it back, sell the next day's ATM option, move the stop to the new break-even ± buffer |

| | BTC | XAUT (gold) |
|---|---|---|
| Future | BTCUSD perpetual | XAUTUSD perpetual (Delta has no dated XAUT futures) |
| Options | BTC daily, expire 12:00 UTC (17:30 IST), strikes 200 apart | XAUT daily, expire 16:00 UTC (21:30 IST), strikes 10 apart |
| Stop buffer | 100 points (≈ 0.12%) | 5 points (≈ 0.13%) |
| 1 lot | 0.001 BTC | 0.001 XAUT |
| Most lots from Telegram | 20 | 500 |

The option lots always match the future.
A stop-market order also rests **on Delta** a little beyond the bot's stop, so the future is protected even when the bot or VPS is down. It is cancelled whenever the trade closes, and at every start the bot cancels any of its own stop orders left on Delta (stop orders you placed by hand are not touched).
Telegram gets a start message, every open and close, a status report every 4 hours, and alerts.

## Telegram control (owner only)

Only the Telegram user in `TELEGRAM_ADMIN_ID` (`.env`) can control the bot. Which assets trade is set in `.env` only; the panel controls the assets that are switched on. Everyone else who presses Start on the bot only receives the messages; their commands and button presses are refused (checked by user, so this also holds in groups).

Send `/panel` (or `/start`) to the bot to get the control panel: one block per asset (state, lots, position) and one row of buttons per asset.

| Button / command | What it does |
|---|---|
| ▶️ **Start BTC** / **Start XAUT** | Asks to confirm, then resumes that asset and **opens right away in its current Supertrend direction** (covered call if UP, covered put if DOWN), even if this trend was already traded |
| ⏹ **Stop BTC** / **Stop XAUT** | Asks to confirm, then closes that asset's open position (option, future, and its stop order on Delta) and opens nothing more on it, not even on a flip, until Start. Stays stopped across restarts. The other asset keeps running |
| ➖ / ➕ then ✅ **Apply** | Changes that asset's lots (steps of 1, then 5, 10, 50; up to `TG_MAX_LOTS`): written to `LOTS_BTC` / `LOTS_XAUT` in `.env` and the open position is resized at once |
| `/lots BTC 2`, `/lots XAUT 100` | Same, in one message (`/lots N` when only one asset trades) |
| 📊 **Status** / `/status` (`/status XAUT`) | Status report of every asset (or one), sent only to you |

Start, Stop and lots changes are announced to every subscriber.

## Backtest: BTC (`npm run backtest`)

Delta BTCUSD 4H candles, 7 Nov 2024 → 10 Dec 2026 (763 days, BTC 76,094 → 47,228, −38%). P&L in **points** = USD per 1 BTC of position; with `LOTS_BTC=1` (0.001 BTC) divide by 1,000 for dollars.

| | |
|---|---|
| Net P&L | **+210,092 pts** ($210 at LOTS_BTC=1) |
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

## Backtest: gold (`npm run backtest -- XAUT`)

XAUTUSD has only been listed on Delta since 17 Apr 2026, so this covers Delta XAUTUSD 4H candles from 17 Apr → 10 Dec 2026 (237 days, gold 4,844 → 3,726, −23%, realized vol 22%). Points = USD per 1 XAUT (1 oz); with `LOTS_XAUT=1` (0.001 XAUT) divide by 1,000 for dollars.

| | |
|---|---|
| Net P&L | **+822 pts** (+17% on 1 XAUT of notional in 8 months; $0.82 at 1 lot, $82 at 100 lots) |
| Trades | 37 (4.7 a month), 30% won |
| Avg win / avg loss | +110 / −15 pts |
| Profit factor | 3.12 |
| Max drawdown | 130 pts |
| Premium collected / fees | 3,256 / 128 pts |
| Profitable months | 6 of 8 |

Options are priced at a constant **35% IV** with ±2% bid/ask. Delta's own price for the next-day ATM XAUT option was 36% IV (bid) with about ±1.4% bid/ask on 10 Dec 2026. Gold only moved 22% a year, so the bot earns because the options are priced above what gold actually moves. If they were priced at the realized vol, it would lose:

| Change | P&L pts | Max DD |
|---|---|---|
| IV 47% | +2,096 | 104 |
| IV 29% | +203 | 213 |
| IV 23% | −126 | 317 |
| IV = realized vol (22%) | −203 | 380 |
| ±5% option bid/ask | +683 | 135 |
| SL buffer 0 / 2.5 / 10 / 25 pts | +388 / +763 / +761 / +1,709 | 172 / 116 / 156 / 91 |
| No SL (flip exit only) | +2,438 | 442 |
| Future only, no option | +433 | 698 |
| 1H Supertrend instead of 4H | +1,687 | 72 |

That's only 37 trades over 8 months, so treat it as a first look, not proof. The XAUT option book is thin: on 10 Dec the next-day ATM put had an open interest of 447 contracts, the ATM call only 14. Trades go to `data/supertrend-backtest-trades-xaut.csv`.

## Setup

```bash
npm install
cp .env.example .env      # then set TRADE_BTC / TRADE_XAUT, LOTS_BTC / LOTS_XAUT, Telegram token/chat ID, Delta API keys
```

### Configuration

| Where | What |
|---|---|
| `.env` (git-ignored) | `TRADE_BTC`, `TRADE_XAUT` (true/false), `LOTS_BTC`, `LOTS_XAUT`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_ADMIN_ID` (owner), `DELTA_API_KEY`, `DELTA_API_SECRET` only |
| [src/config/settings.ts](src/config/settings.ts) (in git) | `MODE` (paper/live), `DELTA_ENV` and every strategy setting, with a comment on each: Supertrend, strikes, rolls, Telegram status interval (`TG_STATUS_EVERY_HOURS`). Under `assets`: each asset's symbols, option expiry time, stop buffer, state file and backtest settings |

Any setting can also be put in `.env` under the same name (e.g. `MODE=live`); `.env` wins. A setting of one asset takes the asset as prefix, e.g. `XAUT_ST_STOP_BUFFER_POINTS=3`. The old `LOTS=` still sizes BTC when `LOTS_BTC` is missing. Both are checked together at startup (zod); a bad value stops the bot with a clear message.
To change a setting for one run only, set an environment variable with the same name, e.g. `LOTS_XAUT=50 npm start`.
On the VPS, change settings by committing `settings.ts` and deploying: `deploy.sh` resets the code to git, so a direct edit there would be lost.

## Commands

| Command | What it does | Places orders? |
|---|---|---|
| `npm test` | Unit tests (strategy, payoff, stops, rolls, start-up entry, Telegram) | No |
| `npm run typecheck` | TypeScript check | No |
| `npm run test:connection` (`-- XAUT`) | **Health check** of BTC (or XAUT): config, Delta API, clock, candles + Supertrend, option chain + dry-run trades, API keys | No |
| `npm run test:telegram` | Checks the bot token, finds your chat ID if missing, sends one test message | No |
| `npm run test:stop-order` | **Testnet only** (`DELTA_ENV=testnet MODE=live`): places, reads, edits and cancels the exchange stop | Testnet only |
| `npm run backtest` (`-- XAUT`) | Backtests the strategy on BTC (or gold) and compares variants; writes `data/supertrend-backtest-trades*.csv` | No |
| `npm run reset:state` (`-- XAUT`) | Clears the stored trades and positions of both assets (or one), moved to `data/archive/`. Refuses while a position is open in a state or on Delta. Stop the bot first | No |
| `npm start` | Runs the bot (`MODE` from settings.ts or `.env`; paper = simulated fills on real quotes) | Only in `MODE=live` |

A safe paper trial on your PC that doesn't touch the real state file:

```bash
BTC_ST_STATE_FILE=data/trial-btc.json XAUT_ST_STATE_FILE=data/trial-xaut.json npm start   # Ctrl+C to stop; delete data/trial-* afterwards
```

### What `test:connection` checks

1. **Config**: settings and `.env` are valid, which URL, mode and keys are in use.
2. **Public API**: Delta is reachable, the latency, and **clock skew**. Signed requests fail if your PC clock is more than about 5s off.
3. **Candles + Supertrend**: the last closed 4H candle, the Supertrend line, the trend, and recent flips.
4. **Option chain**: the nearest expiry and a **dry run** of both trades: the option it would sell, the stop (break-even ± the asset's buffer) and the Delta stop.
5. **Auth** (only when API keys are set): wallet balances and open positions. If something fails it shows a hint, such as IP not whitelisted, wrong environment or clock skew.
6. **Storage**: the `data/` folder is writable.

## Going live, step by step

1. `npm run test:connection` with no keys. Public checks should pass.
2. Create an API key on Delta (India). Give it Read Data plus Trading permissions and whitelist your IP. Put it in `.env` and run `test:connection` again. Section 5 should pass.
   - Testnet keys only work with `DELTA_ENV=testnet`. Production keys only work with `DELTA_ENV=production`.
3. On testnet, run `npm run test:stop-order` once to confirm Delta accepts the exchange stop.
4. Run `MODE=paper` with `npm start` for a few weeks. It uses real quotes with simulated fills. Trades are saved to `data/supertrend-state.json` (BTC) and `data/supertrend-xaut-state.json` (XAUT).
5. Set `MODE=live`, keep the lots small, and start the bot.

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
cp .env.example .env && nano .env      # TRADE_/LOTS_ per asset, Telegram token + chat ID, Delta API keys (add MODE=live only when ready)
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
| `cat ~/algo/data/supertrend-state.json` | BTC open position and closed trades (`supertrend-xaut-state.json` for gold) |
| `FORCE_RESTART=1 bash deploy.sh` | Redeploy the current commit by hand |

After this, every push to `main` deploys by itself (above). Switch to real money only after weeks of paper:
set `MODE=live` in `.env`, run `npm run test:connection`, then `pm2 restart supertrend-bot --update-env`.

⚠ Never also run `npm start` by hand on the VPS while pm2 runs the bot: two bots would trade the same account.

## Safety features

- **Leg order:** on entry the future is opened first, then the option is sold, so the short option is never uncovered. If the option sell fails, the future is closed again. On exit the option is bought back first, then the future is closed (reduce-only).
- **Stop on Delta:** a stop-market order for the future rests on the exchange (`ST_EXCHANGE_STOP`), moved on every roll.
- **Price-protected orders:** `limit_ioc` orders at ask/bid ± `ORDER_SLIPPAGE_PCT`. Unfilled size is retried with wider slippage.
- **Reconcile on start:** the saved state is compared with the positions on Delta. If they don't match, the bot halts (no trading) and alerts.
  ⚠ Do not hold other manual BTCUSD / BTC option or XAUTUSD / XAUT option positions on this account. The bot would see them as a mismatch and halt that asset.
- **Kill switch:** create an empty file named `KILL_SWITCH` in the project folder to block new entries. Exits keep working.
- **Telegram:** formatted messages on start, open and close, a status report every 4 hours, and alerts when something needs you. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
  Anyone else who opens the bot and presses **Start** is subscribed automatically and gets the same messages; `/stop` unsubscribes (saved in `data/telegram-subscribers.json`). Set `TG_OPEN_SUBSCRIBE: false` in `src/config/settings.ts` to limit messages to `TELEGRAM_CHAT_ID`.

## Project layout

```
src/
  index.ts         entry point (npm start)
  config/          settings.ts (tuning, per-asset settings) + .env (assets, lots, secrets) → one validated config per asset (zod)
  broker/          IBroker interface, DeltaBroker (live), PaperBroker (simulated fills), factory
  data/            closed-candle fetcher
  indicators/      ATR + Supertrend
  strategy/        supertrendSignal (flip), coveredBuilder (0DTE option pick), payoff (expiry payoff + break-even)
  engine/          OrderExecutor (leg ordering), CoveredPositionManager (positions, stops, rolls), telegramControl (panel),
                   SupertrendScheduler (4H candle job + 10 s monitor)
  store/           JSON state persistence
  backtest/        Black-Scholes, Supertrend backtest engine and runner
  scripts/         testConnection, testStopOrder, testTelegram, resetState
tests/             vitest unit tests
```

## Notes

- Run only **one** bot per Delta account (or use sub-accounts).
- Delta prices are per 1 BTC / 1 XAUT. One future or option contract on Delta India is 0.001 BTC or 0.001 XAUT, so P&L in $ = price change × 0.001 × contracts.
- Each asset has its own paper account in `MODE=paper` (`PAPER_START_BALANCE` each).
- The backtest prices options with Black-Scholes at a constant IV, because historical option quotes aren't available from the public API. Treat its results as approximate.
