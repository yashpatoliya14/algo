import { describe, expect, it } from 'vitest';
import type { Config } from '../src/config/index.js';
import { closedReport, openedReport, startReport, statusReport, tradeTotals } from '../src/engine/reports.js';
import type { CoveredPosition, CoveredTrade } from '../src/types.js';
import { duration, ist, money, num } from '../src/utils/telegramFormat.js';

const cfg = {
  MODE: 'paper',
  ST_ATR_PERIOD: 10,
  ST_FACTOR: 3,
  ST_TIMEFRAME: '1h',
  ST_FUTURE_SYMBOL: 'BTCUSD',
  ST_CONTRACTS: 1,
  ST_STRIKE_STEPS: 0,
  ST_EXCHANGE_STOP: true,
  ST_EXCHANGE_STOP_BUFFER_PCT: 0.002,
  ST_ENTRY_TIMEFRAME: '15m',
  ST_EMA_FAST: 9,
  ST_EMA_SLOW: 15,
  ST_TAKE_PROFIT_PCT: 0.5,
  TG_STATUS_EVERY_HOURS: 2,
} as unknown as Config;

const pos: CoveredPosition = {
  id: 'p1',
  direction: 'LONG',
  underlying: 'BTC',
  future: { symbol: 'BTCUSD', productId: 27, side: 'BUY', size: 1, entryPrice: 50790, contractValue: 0.001 },
  option: {
    symbol: 'C-BTC-50800-101226',
    productId: 9,
    side: 'SELL',
    size: 1,
    entryPrice: 787,
    contractValue: 0.001,
    type: 'CALL',
    strike: 50800,
    expiry: '2026-12-10T12:00:00.000Z',
  },
  realizedUsd: 0,
  premiumUsd: 0.787,
  rolls: 0,
  stopLevel: 50003,
  stopOrderId: 's1',
  exchangeStop: 49902.5,
  openedAt: '2026-12-09T18:20:00.000Z',
  signalCandleTime: 0,
};

const trade = (pnlUsd: number, reason: CoveredTrade['reason'] = 'STOP_LOSS'): CoveredTrade => ({
  id: 't',
  direction: 'LONG',
  openedAt: '2026-12-09T18:20:00.000Z',
  closedAt: '2026-12-09T21:40:00.000Z',
  reason,
  futureEntry: 50790,
  futureExit: 50003,
  stopLevel: 50003,
  rolls: 1,
  premiumUsd: 0.787,
  pnlUsd,
});

describe('format helpers', () => {
  it('numbers, money, IST time and durations', () => {
    expect(num(50790)).toBe('50,790.0');
    expect(num(null)).toBe('—');
    expect(money(1.234)).toBe('+$1.23');
    expect(money(-0.4)).toBe('-$0.40');
    expect(ist('2026-12-10T12:00:00Z')).toBe('10 Dec, 17:30 IST');
    expect(duration('2026-12-09T18:20:00Z', '2026-12-09T21:40:00Z')).toBe('3h 20m');
    expect(duration('2026-12-09T00:00:00Z', '2026-12-11T05:00:00Z')).toBe('2d 5h');
  });
});

describe('Telegram reports', () => {
  it('start: settings, account check, what happens next', () => {
    const m = startReport(cfg, null, 'ok');
    expect(m).toContain('🚀 <b>Supertrend Algo Started</b>');
    expect(m).toContain('PAPER (simulated)');
    expect(m).toContain('BTCUSD · 1 lot');
    expect(m).toContain('every 2h');
    expect(m).toContain('✅ Account check');
    expect(m).toContain('EMA 9/15 cross 15m');
    expect(m).toContain('Supertrend(10,3) 1h same way');
    expect(m).toContain('50% of max profit');
    expect(m).toContain('waiting for the next signal (EMA cross + Supertrend)');
  });

  it('opened: legs, premium, both stops, expiry in IST', () => {
    const m = openedReport(cfg, pos, 'EMA 9/15 cross UP (15m) + Supertrend UP (1h)');
    expect(m).toContain('🟢 <b>LONG Opened</b> · BTCUSD');
    expect(m).toContain('BUY 1 lot @ 50,790.0');
    expect(m).toContain('SELL 1 lot C-BTC-50800-101226');
    expect(m).toContain('exp 10 Dec, 17:30 IST');
    expect(m).toContain('50,003.0 (break-even)');
    expect(m).toContain('49,902.5');
    // max profit = (50_800 − 50_790 + 787) × 0.001 = $0.797 → 50% = $0.40
    expect(m).toContain('+$0.40 (50% of max profit)');
  });

  it('closed: result, reason, totals and what is next', () => {
    const t = trade(-0.05);
    const m = closedReport(cfg, t, tradeTotals([trade(1.2), t]));
    expect(m).toContain('❌ <b>LONG Closed</b> · -$0.05');
    expect(m).toContain('Stop hit (break-even)');
    expect(m).toContain('50,790.0 → 50,003.0');
    expect(m).toContain('3h 20m');
    expect(m).toContain('2 · 1 won · +$1.15');
    expect(m).toContain('waiting for the next signal');
    expect(closedReport(cfg, trade(0.4, 'TAKE_PROFIT'), tradeTotals([]))).toContain('Target hit');
    expect(closedReport(cfg, trade(2, 'REVERSAL'), tradeTotals([]))).toContain('Reversing');
  });

  it('status: market, position with open P&L, or flat', () => {
    const open = statusReport(
      cfg,
      { price: 50800, line: 48768.8, trend: 'UP', emaFast: 50750, emaSlow: 50700 },
      { pos, futMark: 50812.5, optMid: 655, openPnl: 0.15 },
      tradeTotals([]),
      false,
    );
    expect(open).toContain('📊 <b>Status Update</b>');
    expect(open).toContain('48,768.8 ▲ UP');
    expect(open).toContain('787.0 → 655.0');
    expect(open).toContain('Open P&amp;L  +$0.15');
    expect(open).toContain('50,750.0 / 50,700.0');
    expect(open).toContain('+$0.40 (50% of max profit)');
    const flat = statusReport(cfg, { price: 50800, line: 51000, trend: 'DOWN' }, null, tradeTotals([]), false);
    expect(flat).toContain('Flat — waiting for the next signal');
    expect(flat).toContain('▼ DOWN');
  });
});
