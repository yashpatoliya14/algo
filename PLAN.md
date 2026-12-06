# 4H EMA 9/15 Crossover — Options Spread Strategy (Node.js + TypeScript)

## 1. Strategy Rules

| Item | Rule |
|---|---|
| Timeframe | 4-hour candles. A signal counts only after the candle has **closed**, so it can't change mid-candle. |
| Indicators | EMA(9) and EMA(15), calculated on candle close prices. |
| **BUY signal** | EMA9 crosses **above** EMA15 → open a **Bull Call Spread** (buy a lower-strike call, sell a higher-strike call). |
| **SELL signal** | EMA9 crosses **below** EMA15 → open a **Bear Put Spread** (buy a higher-strike put, sell a lower-strike put). |
| Reward:risk ≥ 1:1 | You pay a net cost (the debit) to open these spreads. Max loss = debit. Max profit = (gap between strikes − debit). Open a trade only if **max profit ÷ max loss ≥ 1**, meaning debit ≤ strike gap ÷ 2. |
| Take profit | Target = max profit. **Close the spread once profit reaches 70% of max profit**: current spread value ≥ debit + 0.7 × (strike gap − debit). |
| Signal reversal | On the opposite crossover, close any open spread first, then open the new spread in the new direction. |
| After take profit | Stay flat until the next crossover, which will be in the opposite direction. |

### 1.1 Choosing strikes (enforces the 1:1 rule)

1. Long leg = the ATM strike (the strike closest to the current price).
2. Move the short leg one strike further OTM at a time: higher for calls, lower for puts.
3. For each candidate, calculate:
   - `debit = longPrice − shortPrice`
   - `width = |shortStrike − longStrike|` (the strike gap)
   - `ratio = (width − debit) / debit`
4. Use the **first strike where the ratio is ≥ `MIN_RR` (1.0)** and both legs pass a liquidity check (open interest and bid-ask spread).
5. If none qualifies within `MAX_STRIKE_STEPS`, **skip the trade** and log why.

### 1.2 Order of legs (limits margin and exposure to one leg)

- **Entry:** buy the long leg first, then sell the short leg.
- **Exit:** buy back the short leg first, then sell the long leg.
- If the second leg doesn't fill within X seconds, retry once, then unwind the first leg and alert.

### 1.3 Take-profit formula

```
maxProfit    = (width − netDebit) × qty
tpTarget     = TP_PCT × maxProfit            // TP_PCT = 0.70
spreadValue  = longLegLTP − shortLegLTP      // or mid-price
currentPnL   = (spreadValue − netDebit) × qty
exit when      currentPnL ≥ tpTarget
```

---

## 2. Project Structure

```
strategy/
├─ src/
│  ├─ config/
│  │  └─ index.ts             – config validated with zod (.env + strategy params)
│  ├─ broker/
│  │  ├─ IBroker.ts           – interface: getCandles, getOptionChain, getLTP, placeOrder, getPositions
│  │  ├─ PaperBroker.ts       – simulated fills (build and test with this first)
│  │  └─ <Live>Broker.ts      – real broker adapter (Zerodha / Angel / Upstox / Dhan …)
│  ├─ data/
│  │  └─ candles.ts           – fetch history and build 4H candles
│  ├─ indicators/
│  │  └─ ema.ts               – pure EMA function
│  ├─ strategy/
│  │  ├─ signal.ts            – crossover detection → 'BUY' | 'SELL' | null
│  │  ├─ spreadBuilder.ts     – strike selection + reward:risk check
│  │  └─ exitRules.ts         – 70% take profit, reversal, expiry exit
│  ├─ engine/
│  │  ├─ PositionManager.ts   – state machine: FLAT | BULL_CALL | BEAR_PUT
│  │  ├─ OrderExecutor.ts     – leg ordering, retries, unwinding
│  │  └─ Scheduler.ts         – candle-close job + TP monitor loop
│  ├─ store/
│  │  └─ state.ts             – saves the open position to JSON/SQLite, survives restarts
│  ├─ backtest/
│  │  └─ runner.ts            – replays historical candles through the same strategy code
│  ├─ utils/
│  │  ├─ logger.ts            – pino logger
│  │  └─ time.ts              – IST, market hours, holidays
│  └─ index.ts
├─ tests/                     – vitest unit tests (ema, signal, spreadBuilder, exitRules)
├─ .env.example
├─ package.json
└─ tsconfig.json
```

### 2.1 Main types

```ts
type Signal = 'BUY' | 'SELL';
type SpreadType = 'BULL_CALL' | 'BEAR_PUT';

interface Leg {
  symbol: string;
  strike: number;
  optionType: 'CE' | 'PE';
  side: 'BUY' | 'SELL';
  qty: number;
  entryPrice: number;
}

interface SpreadPosition {
  id: string;
  type: SpreadType;
  expiry: string;
  longLeg: Leg;
  shortLeg: Leg;
  netDebit: number;
  width: number;
  maxProfit: number;
  maxLoss: number;
  tpTarget: number;          // 0.7 * maxProfit
  openedAt: Date;
  signalCandleTime: Date;
}

interface IBroker {
  getCandles(symbol: string, interval: string, from: Date, to: Date): Promise<Candle[]>;
  getOptionChain(underlying: string, expiry: string): Promise<OptionQuote[]>;
  getLTP(symbols: string[]): Promise<Record<string, number>>;
  placeOrder(order: OrderRequest): Promise<OrderResult>;
  getPositions(): Promise<BrokerPosition[]>;
}
```

---

## 3. Runtime Flow

```
[On each 4H candle close]
  fetch candles (≥ 100 for EMA warm-up) → calc EMA9 / EMA15 → detect cross
    ├─ no cross → nothing
    └─ cross →
         if position open & opposite direction → close it (short leg first)
         → build spread → R:R ≥ 1 ? → place (long leg first) → save state
                                    : skip + log

[Every 15–30s while market open & position open]
  get long-leg / short-leg LTP (or mid) → spreadValue = long − short
  pnl = (spreadValue − netDebit) × qty
  if pnl ≥ 0.7 × maxProfit        → close spread → state = FLAT
  if expiry day & time ≥ cutoff    → close spread → state = FLAT
```

### 3.1 Position state machine

```
          BUY cross                      SELL cross
FLAT ───────────────► BULL_CALL   FLAT ───────────────► BEAR_PUT
BULL_CALL ── SELL cross ──► close ──► BEAR_PUT
BEAR_PUT  ── BUY cross  ──► close ──► BULL_CALL
BULL_CALL / BEAR_PUT ── 70% TP or expiry exit ──► FLAT
```

**On startup:** load the saved state and compare it with the broker's actual positions. If they don't match, alert and don't trade.

---

## 4. Edge Cases

- **EMA warm-up:** load ≥ 100 historical 4H candles before the first signal.
- **Candle alignment:** Indian markets trade 6h15m a day, so 4H candles would be 9:15–13:15 and 13:15–15:30. This must match the chart you use.
- **Only one leg filled:** retry, then unwind the filled leg and send an alert.
- **Liquidity:** skip strikes with low open interest or a wide bid-ask spread.
- **Expiry:** pick the nearest expiry with ≥ `EXPIRY_MIN_DAYS` left, and close by `EXPIRY_EXIT_TIME` on expiry day.
- **Holidays / market hours:** no signals or orders outside trading hours.
- **Restart:** save state after every action, and check it against broker positions on startup.

---

## 5. Build Phases

| Phase | Work | Output |
|---|---|---|
| 1. Setup | TypeScript, tsx, zod, dotenv, pino, node-cron, vitest | Project skeleton runs |
| 2. Core logic | EMA, crossover detection, `spreadBuilder` (reward:risk), `exitRules`, all as pure functions | Unit tests pass |
| 3. Backtest | Replay historical 4H candles. Historical option prices are hard to get, so option pricing will be approximated with Black-Scholes at first. | Signal count, win rate, P&L report |
| 4. Paper trading | Full engine running against `PaperBroker` with live market data | Simulated trades logged |
| 5. Live adapter | Real broker API, small-size mode, kill switch | Live orders |
| 6. Alerts | Telegram / console notification for every entry, exit and error | Notifications |

---

## 6. Configuration (`.env`)

```
UNDERLYING=NIFTY
TIMEFRAME=4h
EMA_FAST=9
EMA_SLOW=15
MIN_RR=1.0
TP_PCT=0.70
MAX_STRIKE_STEPS=6
LOTS=1
EXPIRY_MIN_DAYS=2
EXPIRY_EXIT_TIME=14:30
TP_POLL_SEC=20
MODE=paper            # paper | live
```

---

## 7. Open Questions

1. **Market and instrument:** Indian index options (NIFTY / BANKNIFTY / SENSEX), stock options, or crypto options (Delta Exchange / Deribit)?
2. **Broker or data API:** Zerodha Kite, Angel One SmartAPI, Upstox, Dhan, or something else? Are API keys available?
3. **How 4H candles are cut:** should they match TradingView (9:15–13:15, 13:15–15:30)?
4. **Expiry:** nearest weekly expiry, or the next one when fewer than N days remain? Should the spread be closed before expiry if neither take profit nor a reversal happens?
5. **Stop loss:** max loss is already capped at the debit paid. Is an early stop also needed, for example exit at a 50% loss of the debit?
6. **Start mode:** backtest plus paper trading first (recommended), or live directly?
