/**
 * The Telegram messages the user sees: start, position opened, position closed, periodic status.
 * Everything else is only logged (errors that need action are sent as alerts by the Notifier).
 */
import type { Config } from '../config/index.js';
import { takeProfitUsd } from '../strategy/payoff.js';
import type { CoveredPosition, CoveredTrade, ExitReason } from '../types.js';
import { duration, esc, ist, money, num, rows } from '../utils/telegramFormat.js';

export interface PositionSnapshot {
  pos: CoveredPosition;
  futMark: number;
  /** Current mid of the short option (null when no option is open). */
  optMid: number | null;
  openPnl: number;
}

/** Indicators at the last closed candle, for the status report. */
export interface MarketInfo {
  price: number;
  /** Supertrend line and direction (trend timeframe). */
  line: number;
  trend: 'UP' | 'DOWN' | null;
  /** EMA fast / slow (entry timeframe). */
  emaFast?: number;
  emaSlow?: number;
}

export interface TradeTotals {
  count: number;
  wins: number;
  pnlUsd: number;
}

export function tradeTotals(trades: CoveredTrade[]): TradeTotals {
  return {
    count: trades.length,
    wins: trades.filter((t) => t.pnlUsd > 0).length,
    pnlUsd: trades.reduce((a, t) => a + t.pnlUsd, 0),
  };
}

const REASON: Record<ExitReason, string> = {
  STOP_LOSS: 'Stop hit (break-even)',
  EXCHANGE_STOP: 'Delta stop order filled',
  TAKE_PROFIT: 'Target hit (share of max profit)',
  TREND_FLIP: 'Supertrend turned against it',
  REVERSAL: 'Opposite signal',
  MANUAL: 'Closed manually',
};

const icon = (d: CoveredPosition['direction']) => (d === 'LONG' ? '🟢' : '🔴');
const lots = (n: number) => `${n} lot${n === 1 ? '' : 's'}`;
const footer = (cfg: Config) => `<i>${cfg.MODE === 'live' ? 'LIVE' : 'PAPER'} · ${ist(Date.now())}</i>`;
const WAITING = '📌 Flat — waiting for the next signal (EMA cross + Supertrend).';
const pct = (v: number) => `${(v * 100).toFixed(0)}%`;
/** "$0.39 (50% of max)" or null when the position has no target right now. */
const targetText = (cfg: Config, pos: CoveredPosition) => {
  const t = takeProfitUsd(pos, cfg.ST_TAKE_PROFIT_PCT);
  return t === null ? null : `+$${t.toFixed(2)} (${pct(cfg.ST_TAKE_PROFIT_PCT)} of max profit)`;
};
const totalsLine = (t: TradeTotals) =>
  t.count ? `<b>All trades:</b> ${t.count} · ${t.wins} won · ${money(t.pnlUsd)}` : '<b>All trades:</b> none yet';

export function startReport(
  cfg: Config,
  pos: CoveredPosition | null,
  check: 'ok' | 'halted' | 'skipped',
): string {
  const strike = cfg.ST_STRIKE_STEPS === 0 ? 'ATM' : `${cfg.ST_STRIKE_STEPS} OTM`;
  const stop = cfg.ST_EXCHANGE_STOP
    ? `Break-even + Delta ${(cfg.ST_EXCHANGE_STOP_BUFFER_PCT * 100).toFixed(1)}%`
    : 'Break-even';
  const position = pos
    ? `📌 Open position restored: <b>${pos.direction}</b> ${esc(pos.future.symbol)}` +
      (pos.option ? ` + ${esc(pos.option.symbol)}` : '')
    : WAITING;
  const checkLine = {
    ok: '✅ Account check: positions match Delta.',
    halted: '⛔ <b>Account check failed — trading HALTED.</b>',
    skipped: '⚪ Account check: skipped.',
  }[check];
  return [
    '🚀 <b>Supertrend Algo Started</b>',
    rows([
      ['Mode', cfg.MODE === 'live' ? 'LIVE (real orders)' : 'PAPER (simulated)'],
      ['Signal', `EMA ${cfg.ST_EMA_FAST}/${cfg.ST_EMA_SLOW} cross ${cfg.ST_ENTRY_TIMEFRAME}`],
      ['Trend', `Supertrend(${cfg.ST_ATR_PERIOD},${cfg.ST_FACTOR}) ${cfg.ST_TIMEFRAME} same way`],
      ['Future', `${cfg.ST_FUTURE_SYMBOL} · ${lots(cfg.ST_CONTRACTS)}`],
      ['Option', `Sell ${strike} · nearest expiry`],
      ['Stop', stop],
      ['Target', cfg.ST_TAKE_PROFIT_PCT > 0 ? `${pct(cfg.ST_TAKE_PROFIT_PCT)} of max profit` : 'off'],
      ['Updates', cfg.TG_STATUS_EVERY_HOURS > 0 ? `every ${cfg.TG_STATUS_EVERY_HOURS}h` : 'off'],
    ]),
    checkLine,
    position,
    footer(cfg),
  ].join('\n\n');
}

export function openedReport(cfg: Config, pos: CoveredPosition, why: string): string {
  const f = pos.future;
  const o = pos.option;
  const items: [string, string][] = [
    ['Signal', why],
    ['Future', `${f.side} ${lots(f.size)} @ ${num(f.entryPrice)}`],
  ];
  if (o) {
    items.push(['Option', `SELL ${lots(o.size)} ${o.symbol}`]);
    items.push(['', `@ ${num(o.entryPrice)} · exp ${ist(o.expiry)}`]);
  }
  items.push(['Premium', `$${pos.premiumUsd.toFixed(2)}`]);
  items.push(['Stop', `${num(pos.stopLevel)} (break-even)`]);
  const target = targetText(cfg, pos);
  if (target) items.push(['Target', target]);
  if (cfg.ST_EXCHANGE_STOP) items.push(['Delta SL', pos.exchangeStop ? num(pos.exchangeStop) : 'not placed — retrying']);
  return [`${icon(pos.direction)} <b>${pos.direction} Opened</b> · ${esc(f.symbol)}`, rows(items), footer(cfg)].join('\n\n');
}

export function closedReport(cfg: Config, t: CoveredTrade, totals: TradeTotals): string {
  const next =
    t.reason === 'REVERSAL'
      ? '📌 Reversing — opening the opposite side now.'
      : WAITING;
  return [
    `${t.pnlUsd >= 0 ? '✅' : '❌'} <b>${t.direction} Closed</b> · ${money(t.pnlUsd)}`,
    rows([
      ['Reason', REASON[t.reason]],
      ['Future', `${num(t.futureEntry)} → ${num(t.futureExit)}`],
      ['Premium', `$${t.premiumUsd.toFixed(2)} · ${t.rolls} roll${t.rolls === 1 ? '' : 's'}`],
      ['P&L', money(t.pnlUsd)],
      ['Held', duration(t.openedAt, t.closedAt)],
    ]),
    totalsLine(totals),
    next,
    footer(cfg),
  ].join('\n\n');
}

export function statusReport(
  cfg: Config,
  market: MarketInfo,
  snap: PositionSnapshot | null,
  totals: TradeTotals,
  halted: boolean,
): string {
  const trend = market.trend === 'UP' ? '▲ UP' : market.trend === 'DOWN' ? '▼ DOWN' : '—';
  const parts = [
    '📊 <b>Status Update</b>',
    rows([
      [cfg.ST_FUTURE_SYMBOL, num(snap?.futMark ?? market.price)],
      [`ST ${cfg.ST_TIMEFRAME}`, `${num(market.line)} ${trend}`],
      ...(market.emaFast !== undefined && market.emaSlow !== undefined
        ? ([[`EMA ${cfg.ST_ENTRY_TIMEFRAME}`, `${num(market.emaFast)} / ${num(market.emaSlow)}`]] as [string, string][])
        : []),
    ]),
  ];
  if (snap) {
    const { pos } = snap;
    const f = pos.future;
    const o = pos.option;
    const items: [string, string][] = [
      ['Future', `${f.side} ${lots(f.size)} @ ${num(f.entryPrice)}`],
      ['Now', num(snap.futMark)],
      ['Option', o ? o.symbol : 'none (re-selling)'],
    ];
    if (o) items.push(['Sold/Now', `${num(o.entryPrice)} → ${num(snap.optMid)}`]);
    items.push(['Stop', `${num(pos.stopLevel)}${pos.exchangeStop ? ` · Delta ${num(pos.exchangeStop)}` : ''}`]);
    items.push(['Premium', `$${pos.premiumUsd.toFixed(2)} · ${pos.rolls} roll${pos.rolls === 1 ? '' : 's'}`]);
    items.push(['Open P&L', money(snap.openPnl)]);
    const target = targetText(cfg, pos);
    if (target) items.push(['Target', target]);
    parts.push(`${icon(pos.direction)} <b>Position: ${pos.direction}</b>${halted ? ' ⛔ HALTED' : ''}`, rows(items));
  } else {
    parts.push(`⚪ <b>Position:</b> Flat${halted ? ' ⛔ HALTED' : ' — waiting for the next signal'}`);
  }
  parts.push(totalsLine(totals), footer(cfg));
  return parts.join('\n\n');
}
