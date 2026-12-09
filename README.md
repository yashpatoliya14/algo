# EMA 9/15 Crossover → Options Spread Bot (Delta Exchange)

On every closed **4H candle** the bot checks for an EMA 9 / EMA 15 crossover:

| Signal | Action |
|---|---|
| EMA9 crosses **above** EMA15 (BUY) | Open a **Bull Call Spread**: buy the ATM call, sell a higher-strike call |
| EMA9 crosses **below** EMA15 (SELL) | Open a **Bear Put Spread**: buy the ATM put, sell a lower-strike put |
| Opposite signal while a spread is open | Close the open spread, then open the new one |
| Spread reaches **70% of max profit** | Close it and stay flat until the next crossover |

The short strike is the first one out-of-the-money where **max profit ÷ max loss ≥ 1** (`MIN_RR`). If no strike qualifies, the trade is skipped.
See [PLAN.md](PLAN.md) for the full design.

**Second bot in this repo: 1H Supertrend + future + short 0DTE option** (`npm run start:supertrend`).
On a Supertrend flip UP it buys the BTCUSD future and sells the nearest-expiry call; on a flip DOWN it sells the
future and sells the nearest-expiry put. The stop sits at the break-even of the combined payoff and moves when the
option is rolled. See [PLAN-SUPERTREND.md](PLAN-SUPERTREND.md).

## Setup

```bash
npm install
cp .env.example .env      # then add API keys, Telegram token/chat ID, MODE
```

### Configuration

| Where | What |
|---|---|
| `.env` (git-ignored) | Secrets and run mode only: `MODE`, `DELTA_ENV`, `DELTA_API_KEY`, `DELTA_API_SECRET`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` |
| [src/config/settings.ts](src/config/settings.ts) (in git) | Every strategy setting, with a comment on each: Supertrend, strikes, size, stops, rolls, Telegram hourly status, EMA bot, backtests |

Both are checked together at startup (zod); a bad value stops the bot with a clear message.
To change a setting for one run only, set an environment variable with the same name, e.g. `ST_CONTRACTS=2 npm run start:supertrend`.
On the VPS, change settings by committing `settings.ts` and deploying: `deploy.sh` resets the code to git, so a direct edit there would be lost.

## Commands

| Command | What it does |
|---|---|
| `npm run test:connection` | **Read-only health check. Places no orders.** Run this first. |
| `npm run backtest` | Replays the strategy on Delta candles and writes `data/backtest-trades.csv` |
| `npm start` | Runs the bot (`MODE=paper` by default) |
| `npm run test:stop-order` | **Testnet only.** Checks Delta accepts the Supertrend bot's exchange stop (place, read, edit, cancel) |
| `npm run start:supertrend` | Runs the Supertrend covered-option bot (own state file and paper book) |
| `npm run backtest:supertrend` | Backtests the Supertrend bot and compares variants; writes `data/supertrend-backtest-trades.csv` |
| `npm test` | Unit tests |
| `npm run typecheck` | TypeScript check |

### What `test:connection` checks

1. **Config**: `.env` is valid, which URL, mode and keys are in use.
2. **Public API**: Delta is reachable, the latency, and **clock skew**. Signed requests fail if your PC clock is more than about 5s off.
3. **Candles + EMA**: the last closed 4H candle, current EMA9/EMA15, the trend, and recent crossovers.
4. **Option chain**: available expiries, the expiry the bot would pick, and a **dry run** of both the Bull Call and the Bear Put spread, with strikes, debit, R:R, max profit/loss in $ and the TP level.
5. **Auth** (only when API keys are set): wallet balances and open positions. If something fails it shows a hint, such as IP not whitelisted, wrong environment or clock skew.
6. **Storage**: the `data/` folder is writable.

## Going live, step by step

1. `npm run test:connection` with no keys. Public checks should pass.
2. Create an API key on Delta (India). Give it Read Data plus Trading permissions and whitelist your IP. Put it in `.env` and run `test:connection` again. Section 5 should pass.
   - Testnet keys only work with `DELTA_ENV=testnet`. Production keys only work with `DELTA_ENV=production`.
3. Run `MODE=paper` with `npm start` for a while. It uses real quotes with simulated fills. Trades are saved to `data/state.json`.
4. Set `MODE=live`, keep `CONTRACTS=1`, and start the bot.

## Deploying to a VPS (GitHub Actions + pm2)

On every push to `main`, [.github/workflows/deploy.yml](.github/workflows/deploy.yml) does two things:
1. Runs the type check and tests on GitHub.
2. Connects to the VPS over SSH and runs [deploy.sh](deploy.sh).

`deploy.sh` then:
1. Pulls `main`.
2. Runs `npm ci`, the type check and the tests.
3. Runs the read-only connection test.
4. Restarts the bot with pm2 ([ecosystem.config.cjs](ecosystem.config.cjs)).
5. Checks that the bot is online. If any step fails, it **rolls back** to the previous commit.

`.env` and `data/` are never touched.

Required repository secrets: `VPS_HOST`, `VPS_USERNAME`, `VPS_PORT`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`.
Optional repository **variable**: `VPS_APP_DIR`, the folder of the clone on the VPS. The default is `~/algo`.

One-time VPS setup, as the same user as `VPS_USERNAME`:

```bash
git clone https://github.com/yashpatoliya14/algo.git ~/algo
cd ~/algo && cp .env.example .env && nano .env    # API keys, Telegram, MODE
bash deploy.sh                                     # first deploy by hand
pm2 startup                                        # then run the command it prints (auto-start on reboot)
```

Useful commands on the VPS: `pm2 status`, `pm2 logs ema-spread-bot`, `pm2 restart ema-spread-bot`,
`FORCE_RESTART=1 bash deploy.sh`.
Install `pm2 install pm2-logrotate` so the log files don't grow forever.

## Safety features

- **Leg order:** on entry the long leg is bought first, then the short leg is sold. On exit the short leg is bought back first. If the second leg fails, the first leg is unwound.
- **Price-protected orders:** `limit_ioc` orders at ask/bid ± `ORDER_SLIPPAGE_PCT`. Unfilled size is retried with wider slippage.
- **Reconcile on start:** the saved state is compared with the positions on Delta. If they don't match, the bot halts (no trading) and alerts.
  ⚠ Do not hold other manual positions in the same underlying's options on this account. The bot would see them as a mismatch.
- **Kill switch:** create an empty file named `KILL_SWITCH` in the project folder to block new entries. Exits keep working.
- **Expiry exit:** the spread is closed `EXPIRY_EXIT_MINUTES` before settlement.
- **Telegram alerts (optional):** set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.

## Project layout

```
src/
  config/          settings.ts (tuning) + .env (secrets) → validated config (zod)
  broker/          IBroker interface, DeltaBroker (live), PaperBroker (simulated fills), factory
  data/            closed-candle fetcher
  indicators/      EMA, ATR, Supertrend
  strategy/        signal (crossover), spreadBuilder (strikes + R:R), exitRules (70% TP / SL / expiry)
                   supertrendSignal (flip), coveredBuilder (0DTE option pick), payoff (expiry payoff + break-even)
  engine/          OrderExecutor (leg ordering), PositionManager (state machine), Scheduler (4H job + TP monitor)
                   CoveredPositionManager + SupertrendScheduler (Supertrend bot)
  store/           JSON state persistence
  backtest/        Black-Scholes, backtest engines and runners (EMA spread, Supertrend)
  scripts/         testConnection
tests/             vitest unit tests
```

## Adding another platform

Implement `src/broker/IBroker.ts` (candles, option chain, quotes, product, placeOrder, positions, balances) and return it from `src/broker/factory.ts`. The strategy and engine code stays the same.

## Notes

- Run only **one** bot per Delta account (or use sub-accounts): each bot's startup check treats BTC option positions it didn't open as a mismatch and halts.
- Delta option prices are per 1 BTC. One BTC option contract on Delta India is 0.001 BTC, so P&L in $ = price change × 0.001 × contracts.
- The backtest prices options with Black-Scholes at a constant IV, because historical option quotes aren't available from the public API. Treat its results as approximate.
