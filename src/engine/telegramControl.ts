/**
 * Owner-only control of the strategy from Telegram. The Notifier lets only TELEGRAM_ADMIN_ID through;
 * everyone else just receives the messages.
 *
 *   /panel (or /start)  control panel with buttons:
 *       ▶️ Start   → resume trading and open NOW in the current Supertrend direction (asks to confirm)
 *       ⏹ Stop    → close the open position (option, future, Delta stop) and stop trading (asks to confirm)
 *       ➖ / ➕    → choose the lots, ✅ Apply → saved to LOTS in .env, open position resized
 *       📊 Status  → status report, to the owner only
 *   /lots N             set the lots directly
 *   /status             status report
 *
 * Every action runs under the scheduler lock, so it never overlaps the candle job or the stop monitor.
 */
import fs from 'node:fs';
import type { Config } from '../config/index.js';
import type { Buttons, ControlEvent, Notifier } from '../utils/notifier.js';
import { esc } from '../utils/telegramFormat.js';
import type { CoveredPositionManager } from './CoveredPositionManager.js';
import type { SupertrendScheduler } from './SupertrendScheduler.js';

/** Sets KEY=value in an env file (replaces the line, or appends it), keeping every other line. */
export function setEnvValue(file: string, key: string, value: string): void {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  const next = re.test(text) ? text.replace(re, line) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, next);
  fs.renameSync(tmp, file);
}

const lotsText = (n: number, cv: number) => `${n} lot${n === 1 ? '' : 's'} (${Number((n * cv).toFixed(6))} BTC)`;

export class TelegramControl {
  /** Lots chosen with ➖/➕ but not applied yet. */
  private pendingLots: number | null = null;

  constructor(
    private readonly notify: Notifier,
    private readonly pm: CoveredPositionManager,
    private readonly cfg: Config,
    private readonly scheduler: () => SupertrendScheduler | undefined,
    private readonly envFile: string,
  ) {}

  attach(): void {
    this.notify.onControl((e) => this.handle(e));
  }

  // ───────────── panel ─────────────

  panelHtml(note?: string): string {
    const p = this.pm.position;
    const state = this.pm.halted ? '⛔ HALTED' : this.pm.state.paused ? '⏹ STOPPED' : '▶️ RUNNING';
    const lines = [
      '🎛 <b>Strategy control</b>',
      `<pre>Strategy  ${state}\n` +
        `Mode      ${this.cfg.MODE === 'live' ? 'LIVE (real orders)' : 'PAPER'}\n` +
        `Lots      ${lotsText(this.cfg.ST_CONTRACTS, this.cfg.BT_CONTRACT_VALUE)}` +
        (this.pendingLots !== null ? `\nNew lots  ${this.pendingLots} (press Apply)` : '') +
        `\nPosition  ${p ? `${p.direction} ${p.future.size}x ${p.future.symbol}${p.option ? ` + ${p.option.size}x ${p.option.symbol}` : ''}` : 'flat'}</pre>`,
    ];
    if (note) lines.push(note);
    return lines.join('\n\n');
  }

  panelButtons(): Buttons {
    const shown = this.pendingLots ?? this.cfg.ST_CONTRACTS;
    const rows: Buttons = [
      [
        ['▶️ Start', 'start'],
        ['⏹ Stop', 'stop'],
      ],
      [
        ['➖', 'lots:-'],
        [`📦 ${shown} lot${shown === 1 ? '' : 's'}`, 'noop'],
        ['➕', 'lots:+'],
      ],
    ];
    if (this.pendingLots !== null) {
      rows.push([
        [`✅ Apply ${this.pendingLots} lots`, 'lots:apply'],
        ['✖ Cancel', 'lots:cancel'],
      ]);
    }
    rows.push([
      ['📊 Status', 'status'],
      ['🔄 Refresh', 'panel'],
    ]);
    return rows;
  }

  // ───────────── events ─────────────

  async handle(e: ControlEvent): Promise<void> {
    if (e.kind === 'command') {
      if (e.name === '/lots') {
        const n = Number(e.args[0]);
        if (!e.args[0] || !Number.isInteger(n)) {
          await this.notify.sendTo(e.chatId, `Send <code>/lots N</code>, e.g. <code>/lots 2</code> (1–${this.cfg.TG_MAX_LOTS}).`);
          return;
        }
        await this.notify.sendTo(e.chatId, await this.applyLots(n));
        return;
      }
      if (e.name === '/status') {
        await this.notify.sendTo(e.chatId, await this.status());
        return;
      }
      await this.notify.sendTo(e.chatId, this.panelHtml(), this.panelButtons());
      return;
    }

    // Buttons: answer at once (removes the spinner), then act and update the panel.
    const show = (note?: string, buttons = this.panelButtons()) =>
      this.notify.editMessage(e.chatId, e.messageId, this.panelHtml(note), buttons);
    switch (e.data) {
      case 'noop':
      case 'panel':
        await this.notify.answerCallback(e.callbackId);
        await show();
        return;
      case 'status':
        await this.notify.answerCallback(e.callbackId);
        await this.notify.sendTo(e.chatId, await this.status());
        return;
      case 'lots:-':
      case 'lots:+': {
        const cur = this.pendingLots ?? this.cfg.ST_CONTRACTS;
        const next = Math.min(this.cfg.TG_MAX_LOTS, Math.max(1, cur + (e.data === 'lots:+' ? 1 : -1)));
        this.pendingLots = next === this.cfg.ST_CONTRACTS ? null : next;
        await this.notify.answerCallback(e.callbackId, `${next} lot${next === 1 ? '' : 's'}`);
        await show();
        return;
      }
      case 'lots:cancel':
        this.pendingLots = null;
        await this.notify.answerCallback(e.callbackId, 'Cancelled');
        await show();
        return;
      case 'lots:apply': {
        const n = this.pendingLots;
        this.pendingLots = null;
        await this.notify.answerCallback(e.callbackId, n === null ? 'Nothing to apply' : `Applying ${n} lots…`);
        await show(n === null ? undefined : await this.applyLots(n));
        return;
      }
      case 'stop':
        await this.notify.answerCallback(e.callbackId);
        await show(
          this.pm.position
            ? `⏹ <b>Stop the strategy?</b>\nThis closes the open <b>${this.pm.position.direction}</b> now (option, future and the Delta stop) and opens nothing until you press Start.`
            : '⏹ <b>Stop the strategy?</b>\nNo position is open. No new trades until you press Start.',
          [
            [
              ['✅ Yes, stop', 'stop:yes'],
              ['✖ Cancel', 'panel'],
            ],
          ],
        );
        return;
      case 'stop:yes':
        await this.notify.answerCallback(e.callbackId, 'Stopping…');
        await show(await this.stop());
        return;
      case 'start': {
        await this.notify.answerCallback(e.callbackId);
        const s = this.scheduler();
        const t = s ? await s.exclusive(() => s.currentTrend()) : null;
        const dir = t?.trend === 'UP' ? 'LONG (buy future + sell ATM call)' : t?.trend === 'DOWN' ? 'SHORT (sell future + sell ATM put)' : null;
        await show(
          this.pm.position && !this.pm.state.paused
            ? `▶️ Already running with a ${this.pm.position.direction} position open.`
            : `▶️ <b>Start the strategy?</b>\n${dir ? `Supertrend is <b>${t!.trend}</b> → opens <b>${dir}</b> right now with ${lotsText(this.cfg.ST_CONTRACTS, this.cfg.BT_CONTRACT_VALUE)}.` : 'Supertrend direction not available yet.'}`,
          this.pm.position && !this.pm.state.paused
            ? this.panelButtons()
            : [
                [
                  ['✅ Yes, start', 'start:yes'],
                  ['✖ Cancel', 'panel'],
                ],
              ],
        );
        return;
      }
      case 'start:yes':
        await this.notify.answerCallback(e.callbackId, 'Starting…');
        await show(await this.start());
        return;
      default:
        await this.notify.answerCallback(e.callbackId, 'Unknown button — send /panel');
    }
  }

  // ───────────── actions ─────────────

  private async withScheduler<T>(fn: (s: SupertrendScheduler) => Promise<T>): Promise<T | string> {
    const s = this.scheduler();
    if (!s) return '⏳ The bot is still starting — try again in a minute.';
    return s.exclusive(() => fn(s));
  }

  async stop(): Promise<string> {
    const r = await this.withScheduler(async () => {
      const wasOpen = this.pm.position?.direction;
      const res = await this.pm.stopStrategy();
      const text = !res.ok
        ? `⚠️ Closing the ${wasOpen} FAILED — bot HALTED. Check positions on Delta now.`
        : res.closed
          ? `⏹ <b>Strategy STOPPED</b> by the owner. The ${wasOpen} position was closed. No new trades until Start.`
          : '⏹ <b>Strategy STOPPED</b> by the owner. No position was open. No new trades until Start.';
      await this.notify.report(text, `Strategy stopped from Telegram (closed: ${res.closed}, ok: ${res.ok})`);
      return text;
    });
    return r;
  }

  async start(): Promise<string> {
    return this.withScheduler(async (s) => {
      if (this.pm.halted) return '⛔ The bot is HALTED (position mismatch). Fix the positions on Delta and restart it.';
      if (this.pm.position && !this.pm.state.paused) return `▶️ Already running with a ${this.pm.position.direction} position open.`;
      this.pm.startStrategy();
      const t = await s.currentTrend();
      if (!t.trend || t.since === null) {
        await this.notify.report('▶️ <b>Strategy STARTED</b> by the owner. Supertrend not ready yet: the next flip will trade.', 'Strategy started from Telegram (no trend yet)');
        return '▶️ Started. Supertrend direction not available yet: the next flip will trade.';
      }
      if (this.pm.position) {
        await this.notify.report('▶️ <b>Strategy STARTED</b> by the owner.', 'Strategy started from Telegram (position already open)');
        return `▶️ Started. A ${this.pm.position.direction} position is already open.`;
      }
      await this.notify.report(
        `▶️ <b>Strategy STARTED</b> by the owner. Supertrend is ${t.trend}: opening ${t.trend === 'UP' ? 'LONG' : 'SHORT'} now.`,
        `Strategy started from Telegram: entering ${t.trend}`,
      );
      const opened = await this.pm.enterCurrentTrend(t.trend, t.since, true);
      return opened
        ? `▶️ Started: ${this.pm.position!.direction} opened.`
        : '▶️ Started, but the entry was skipped (see the alert). The next Supertrend flip will trade.';
    });
  }

  async applyLots(n: number): Promise<string> {
    if (!Number.isInteger(n) || n < 1 || n > this.cfg.TG_MAX_LOTS) {
      return `Lots must be a whole number from 1 to ${this.cfg.TG_MAX_LOTS}.`;
    }
    return this.withScheduler(async () => {
      const from = this.cfg.ST_CONTRACTS;
      if (n === from) return `📦 Already ${lotsText(n, this.cfg.BT_CONTRACT_VALUE)}.`;
      setEnvValue(this.envFile, 'LOTS', String(n)); // kept across restarts
      const hadPosition = !!this.pm.position;
      await this.pm.setLots(n);
      const p = this.pm.position;
      const text =
        `📦 <b>Lots changed</b> by the owner: ${from} → ${lotsText(n, this.cfg.BT_CONTRACT_VALUE)}.` +
        (hadPosition && p
          ? ` Open ${p.direction} now ${p.future.size}x future + ${p.option?.size ?? 0}x option.`
          : ' Used from the next trade.');
      await this.notify.report(text, `LOTS ${from} → ${n} from Telegram`);
      return text;
    });
  }

  private async status(): Promise<string> {
    const s = this.scheduler();
    if (!s) return '⏳ The bot is still starting — try again in a minute.';
    try {
      return await s.statusHtml();
    } catch (err) {
      return `⚠️ Status failed: ${esc((err as Error).message)}`;
    }
  }
}
