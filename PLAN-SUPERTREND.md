# 1H Supertrend: Future + Short 0DTE Option, Stop at Break-even

The bot in this repo. Run it with `npm start`; backtest it with `npm run backtest`.

> **Update (Dec 2026):** entries now need a **15m EMA 9/15 crossover in the direction of the 1h Supertrend**
> (a Supertrend flip alone no longer trades), and a **take-profit at 50% of the max profit** was added.
> The start-up entry (`ST_ENTER_ON_START`) was removed. The backtest results in §4 are for the old
> flip-only rules: run `npm run backtest` again for the new ones.

## 1. Rules

| Item | Rule |
|---|---|
| Trend | Supertrend(10, 3) on **closed 1H candles** of `BTCUSD` (same formula as TradingView's built-in `ta.supertrend`) |
| Trigger | EMA 9 / EMA 15 crossover on **closed 15m candles** of `BTCUSD` (TradingView `ta.ema`) |
| **Bullish signal** (EMA 9 crosses above EMA 15, Supertrend UP) | **BUY** the BTCUSD future + **SELL a call** on the nearest expiry ("0DTE") |
| **Bearish signal** (EMA 9 crosses below EMA 15, Supertrend DOWN) | **SELL** the BTCUSD future + **SELL a put** on the nearest expiry |
| Take-profit | Open P&L ≥ **50% of the max profit** at expiry (`ST_TAKE_PROFIT_PCT`): close everything, wait for the next signal |
| Stop-loss | **Always at the break-even of the combined payoff** (see §2). Checked every 10 s on the BTC index price. |
| Exchange stop | A reduce-only **stop-market order on Delta** for the future, 0.2% beyond the break-even. It closes the future even if the bot or VPS is down (see §2.1). |
| Opposite signal | Close everything (option first, then the future), then open the other side |
| After a stop or take-profit | Stay flat until the next signal |
| Option expiry | 10 min before expiry: buy the option back, sell the next expiry's option, and move the stop to the new break-even |

### Defaults I chose (change them in `src/config/settings.ts`)

| Setting | Default | Why |
|---|---|---|
| `ST_STRIKE_STEPS` | `0` (ATM) | Best backtest result at 60% IV. It depends more on options being overpriced than 1 OTM does, see §4. |
| `ST_MIN_MINUTES_TO_EXPIRY` | `60` | "0DTE" = the nearest daily expiry with at least 1 hour left. Delta BTC options expire every day at 12:00 UTC (17:30 IST), so after 11:00 UTC the next day's expiry is used. |
| `ST_ROLL_MINUTES` / `ST_ROLL` | `10` / `true` | The bot never lets an option settle. It closes the option itself, so its records always match the exchange. |
| Size | `ST_CONTRACTS=1` | 1 future contract = 0.001 BTC, covered by exactly 1 option contract (also 0.001 BTC). |
| Leg order | Future first, then the option | The short option is never uncovered. If the option sell fails, the future is closed again. |

## 2. Payoff and the break-even stop

**Bullish (long future + short call)**, per 1 BTC: `P&L = (S − F) + premium − max(S − K, 0)`

- Below the strike the position moves like the future, cushioned by the premium. **Break-even = F − premium.**
- Above the strike the profit is capped at `(K − F) + premium`.

**Bearish (short future + short put):** `P&L = (F − S) + premium − max(K − S, 0)`, so **break-even = F + premium**.

Real example from a paper fill on 9 Dec 2026 (BTC ≈ 50,650):

| | Future | Option sold | Premium | **Stop (break-even)** |
|---|---|---|---|---|
| Bullish | BUY @ 50,646.5 | C-BTC-50800-101226 | 737 | **49,909.5** |
| Bearish | SELL @ 50,642.5 | P-BTC-50400-101226 | 664 | **51,306.5** |

### 2.1 Exchange stop (backstop on Delta)

The bot's own stop lives in the bot: if the bot or VPS is down, nothing closes the position. So the bot also keeps a **stop-market order on Delta** for the future leg:

| | |
|---|---|
| Order | `stop_loss_order`, `market_order`, **reduce-only** (it can only close the future, never open or flip a position), `gtc` |
| Trigger | `mark_price` (`ST_EXCHANGE_STOP_TRIGGER`), less prone to single-trade wicks than the last traded price |
| Level | break-even − 0.2% for longs, + 0.2% for shorts (`ST_EXCHANGE_STOP_BUFFER_PCT`), rounded to the tick away from the price. Example: break-even 50,003.5 → Delta stop 49,903. |
| Why the buffer | The bot exits right at the break-even and cancels the Delta stop first, so the two never both close the future. The Delta stop only fires if the bot is down or the price jumps through both within one 10 s check. |
| Placed | Right after the future and option fill. If placing fails, you get an alert and the bot retries every minute. |
| Moved | After every roll the break-even moves, and the Delta order is edited to the new level (or cancelled and replaced if editing fails). |
| Closing | The bot cancels the Delta stop **before** touching the future. If the cancel fails because the stop already fired, the bot uses that fill and doesn't close the future again. Before any close it also checks that the exchange still holds the future, and closing orders are reduce-only. |
| Fired while the bot ran | Each 10 s check reads the order. When Delta has filled it, the bot buys back the option and records the trade as `EXCHANGE_STOP`. |
| Fired while the bot was down | At startup, before the position check, the bot reads the order, buys back the option and records the trade. |
| Cancelled by hand on Delta | The bot notices and places a new one. |

What it does **not** cover: the **option stays open** until the bot is back. After a bullish stop the short call is left on its own. It loses value as the price falls, but would lose money if the price then shot back above the strike before the bot returns. It expires within 24 h at most.

**Before going live, run `npm run test:stop-order` on testnet once.** Delta's docs don't say whether a stop with `order_type: market_order` is accepted, or which state an untriggered stop reports. The bot assumes `pending` (waiting), `closed` (filled) and `cancelled`, as listed in the docs. The script places, reads, edits and cancels a stop on testnet and refuses to run against production.

How the code finds the break-even ([src/strategy/payoff.ts](src/strategy/payoff.ts)): the expiry payoff is built from the open legs plus everything already booked (options bought back after rolls). Because the payoff is a straight line between strikes, every zero crossing is solved exactly. The stop is the break-even on the losing side of the current price.

After each roll the booked premium lowers the bullish stop (or raises the bearish one), so the stop trails in your favour as premium builds up.

Two things to know:
- **At the stop you lose a little, not zero.** The break-even is the *expiry* payoff. Before expiry the short option still has time value, so closing at the stop costs that time value plus fees and spread. Backtest average loss: about 386 points per BTC.
- **Fees aren't in the break-even** (the bot can't see them). Delta's futures and options fees add roughly 60–100 points per BTC per round trip.

## 2.2 Telegram updates

Telegram (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`) gets only formatted summaries ([src/engine/reports.ts](src/engine/reports.ts)), times in IST:

| Message | When | Content |
|---|---|---|
| 🚀 Algo Started | Bot start / restart | Mode, signal, size in lots, strike, stops, update interval, account check, restored position or "checking the current trend" |
| 🟢/🔴 Opened | A position opens (flip or start-up entry) | Signal, future and option fills, option expiry, premium, break-even stop, Delta stop |
| 📊 Status Update | Every `TG_STATUS_EVERY_HOURS` (default 2, 0 = off) | Price, Supertrend line and trend; position, now vs entry, option sold vs now, both stops, premium, rolls, open P&L; all-trades total |
| ✅/❌ Closed | A position closes (stop, Delta stop, reversal) | Reason, future entry → exit, premium, rolls, P&L, time held, all-trades total, what happens next |
| 🚨 Alert | Something needs you | Failed order or unwind, bot HALTED, Delta stop could not be placed, API key rejected, crash. The same alert at most once per 30 min |

Everything else (each fill, rolls, stop moves, start-up checks) is written to the log only (`pm2 logs supertrend-bot`).
If Delta rejects the API key at startup the bot does not crash-loop (which flooded Telegram before): it alerts and retries every 5 min.

## 3. Code map

| File | What it does |
|---|---|
| [src/indicators/supertrend.ts](src/indicators/supertrend.ts) | ATR (Wilder/RMA) + Supertrend, a port of TradingView's `ta.supertrend` |
| [src/strategy/supertrendSignal.ts](src/strategy/supertrendSignal.ts) | BUY/SELL on the candle where the trend flips |
| [src/strategy/coveredBuilder.ts](src/strategy/coveredBuilder.ts) | Picks the 0DTE expiry, the strike (ATM ± steps), checks liquidity, matches quantity |
| [src/strategy/payoff.ts](src/strategy/payoff.ts) | Expiry payoff of any set of legs, every break-even, and the stop level |
| [src/engine/CoveredPositionManager.ts](src/engine/CoveredPositionManager.ts) | Open / stop / roll / reverse / close; startup check against the exchange |
| [src/engine/SupertrendScheduler.ts](src/engine/SupertrendScheduler.ts) | Hourly candle job + 10 s stop/roll monitor (shared lock, never two trades at once) |
| [src/index.ts](src/index.ts) | Entry point (`npm start`) |
| [src/backtest/supertrendEngine.ts](src/backtest/supertrendEngine.ts), [supertrendRunner.ts](src/backtest/supertrendRunner.ts) | Backtest and variant comparison |

Shared infrastructure: Delta broker, paper broker, order executor (limit IOC with retries), kill switch, Telegram alerts, JSON state file, pm2 setup. The old EMA spread bot was removed; it is in git history before this change.

## 4. Backtest: one year of BTCUSD 1H candles

8,959 candles from 1 Dec 2025 to 9 Dec 2026. BTC fell from 86,607 to 50,660; realised volatility was 46%. P&L is in **points (USD per 1 BTC of position)**, after fees and bid/ask. For 1 contract (0.001 BTC), divide by 1,000.

| Variant | Trades | Win % | P&L pts | Avg win | Avg loss | Profit factor | Max drawdown |
|---|---|---|---|---|---|---|---|
| **Your rules, ATM** (current default, IV 60%) | 221 | 42% | **+68,796** | +1,318 | −407 | 2.31 | 3,824 |
| ATM, but IV = realised vol (46%) | 221 | 25% | **−3,692** | +999 | −353 | 0.94 | 13,084 |
| 1 strike OTM (IV 60%) | 221 | 37% | +63,427 | +1,428 | −386 | 2.18 | 3,756 |
| 1 strike OTM, IV = realised vol (46%) | 221 | 22% | +1,524 | +1,188 | −330 | 1.03 | 9,587 |
| 2 strikes OTM | 221 | 32% | +51,342 | +1,494 | −365 | 1.94 | 5,763 |
| 3 strikes OTM | 221 | 28% | +47,084 | +1,627 | −338 | 1.88 | 5,654 |
| No break-even stop, ATM (exit on flip only) | 221 | 59% | +99,280 | +1,266 | −717 | 2.52 | 6,764 |
| **Future only, no option** (baseline) | 221 | 36% | **−8,390** | +1,919 | −1,148 | 0.95 | 37,569 |

What this says:
1. **The 1H Supertrend alone lost money** over this year (baseline row). The flips by themselves aren't the edge.
2. **The profit comes from the options you sell.** With option prices at 60% IV it earns well. If options were priced at exactly the volatility that actually happened (46%), it breaks even with 1 OTM and loses a little with ATM. So the strategy only works if options are overpriced relative to how much BTC really moves. Today's real 0DTE IV on Delta was about 87%, which favours the seller, but this has to be confirmed with real prices (see §6, phase 1).
3. **The break-even stop is a trade-off.** It hits often (124 of 221 trades), and it halves the worst drawdown (3,756 vs 7,452), but it also gives up about 40% of the profit.
4. **ATM did best when options are overpriced** (60% IV), and worst of the two when they aren't (46%). More premium means a lower break-even, but the upside is capped right at entry, so ATM is almost pure premium collection with a trend filter. If paper trading shows the premium edge is thin, switch to `ST_STRIKE_STEPS=1`.

Caveat: the backtest prices options with Black-Scholes at one fixed IV, because Delta's public API has no historical option prices. Real 0DTE prices have skew, jump around near expiry, and widen in crashes. Treat these numbers as a direction, not a forecast.

## 5. Suggestions

In order of importance:

1. **Prove the edge with real option prices before going live.** Run in paper mode for 3–4 weeks. The paper broker fills at real Delta bid/ask, so the P&L in `data/supertrend-state.json` is the real test of point 2 above.
2. ~~Try ATM~~ **Done: ATM is now the default** (`ST_STRIKE_STEPS=0`). Watch point 1 closely: ATM needs the option premium to be rich.
3. **Give the stop a small buffer.** Right at break-even, normal 1H noise (a typical hourly range is several hundred points) hits it: 56% of trades ended on the stop. Worth testing: break-even minus 0.25–0.5 × ATR, or only arming the stop after the first full candle. I haven't built this; it's a small change in `breakEvenStop` callers.
4. **Re-entry after a stop.** Right now a stop means flat until the opposite flip, so a quick dip can knock you out of a long trend. Test re-entering on the next candle close if the trend is still the same.
5. ~~Exchange-side stop~~ **Done** (§2.1). Run `npm run test:stop-order` on testnet once before going live.
6. **Use a tighter price limit for the future leg.** `ORDER_SLIPPAGE_PCT=0.03` (3%) suits options but is very loose for the future. Fills are still at the best price, but the limit is the only protection in a fast market. Add a separate futures limit of about 0.2%.
7. **One bot per Delta account.** The bot halts at startup if it sees BTC options it didn't open. Use a separate sub-account for manual trades or other bots.
8. **Add the real fees to the break-even** once you have actual fills, so that hitting the stop really means about zero loss.

## 6. Rollout plan

- **Phase 0: done.** Code, 51 unit tests, backtest, paper round-trip on real Delta quotes (ATM + paper exchange stop).
- **Phase 0.5: testnet.** Create testnet API keys, run `npm run test:stop-order` with `DELTA_ENV=testnet MODE=live`, and confirm states `pending` → `cancelled`.
- **Phase 1: paper, 3–4 weeks.** `MODE=paper` on the VPS under pm2 (app `supertrend-bot`). Check daily: fills vs the mid price, stop hits, how the roll at 11:50 UTC goes, and P&L vs the backtest.
  - Continue only if paper P&L after fees is positive and the max drawdown stays within what you'd accept.
- **Phase 2: decide the open questions in §8** using the paper data (strike, stop buffer, re-entry). Rerun the backtest with the chosen settings.
- **Phase 3: live, 1 contract** (0.001 BTC; a typical full stop costs about $0.40). Run `npm run test:connection` first. Check margin on Delta for future + short option. Keep `KILL_SWITCH` ready (create a file named `KILL_SWITCH` to block new entries).
- **Phase 4: scale slowly.** Double the size only after about 50 live trades that behave like paper.

## 7. Risks

- **Short-volatility risk.** You're selling options every day. A sharp move against the future loses on the future at full speed below the break-even, and the stop is your only protection. In a crash the price can blow through the stop between two checks.
- **Expiry-hour risk.** 0DTE options swing hard in the last hour and their bid/ask widens. The roll at 11:50 UTC can fill poorly.
- **Bot downtime.** The Delta stop protects the future, but the option is only managed by the bot: after the Delta stop fires, the option stays open until the bot is back (§2.1). If the bot is off at expiry, the option settles on the exchange; on restart the startup check sees the mismatch and halts on purpose, so you'd fix it by hand.
- **Model risk.** The backtest's option prices are synthetic (see §4).

## 8. Decisions for you

1. Strike: ATM (`0`, current default) or 1 strike OTM (`1`)? Decide after paper trading.
2. Stop: exactly at break-even (your rule, current), or break-even with a small ATR buffer?
3. After a stop: stay flat until the next flip (current), or re-enter if the trend is unchanged?
4. Size for phase 3?
