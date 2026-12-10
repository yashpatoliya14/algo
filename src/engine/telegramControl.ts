/**
 * Owner-only control of the strategy from Telegram. The Notifier lets only TELEGRAM_ADMIN_ID through;
 * everyone else just receives the messages. Each asset switched on in .env (TRADE_BTC / TRADE_XAUT) has
 * its own row of buttons on one panel:
 *
 *   /panel (or /start)  control panel:
 *       ▶️ Start BTC   → resume BTC and open NOW in its current Supertrend direction (asks to confirm)
 *       ⏹ Stop BTC    → close BTC's open position (option, future, Delta stop), no new BTC trades (asks to confirm)
 *       ➖ / ➕        → choose BTC's lots, ✅ Apply → saved to LOTS_BTC in .env, open position resized
 *       (the same for XAUT)
 *       ▶️ Start BOTH / ⏹ Stop BOTH → the same for every asset at once (asks to confirm)
 *       📊 Status      → status report of every asset, to the owner only
 *   /lots BTC N         set an asset's lots directly (/lots N when only one asset trades)
 *   /status             status report
 *
 * Works only in the owner's private chat with the bot (the Notifier refuses groups and everyone else).
 * Which assets trade is set in .env only. Every action runs under that asset's scheduler lock, so it
 * never overlaps its candle job or stop monitor.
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

const plural = (n: number) => `${n} lot${n === 1 ? '' : 's'}`;

/** One asset's engine, as the controls see it. `notify` is the asset's own (tagged) notifier. */
export interface AssetEngine {
  cfg: Config;
  notify: Notifier;
  pm: CoveredPositionManager;
  scheduler: () => SupertrendScheduler | undefined;
}

/** Start / Stop / Lots / Status of one asset. */
export class AssetControl {
  /** Lots chosen with ➖/➕ but not applied yet. */
  pendingLots: number | null = null;

  constructor(
    private readonly e: AssetEngine,
    private readonly envFile: string,
  ) {}

  get asset(): string {
    return this.e.cfg.ASSET;
  }

  get badge(): string {
    return this.e.cfg.badge;
  }

  /** "2 lots (0.002 XAUT)" */
  lotsText(n = this.e.cfg.ST_CONTRACTS): string {
    return `${plural(n)} (${Number((n * this.e.cfg.BT_CONTRACT_VALUE).toFixed(6))} ${this.e.cfg.UNDERLYING})`;
  }

  stateText(): string {
    const { pm } = this.e;
    return pm.halted ? '⛔ HALTED' : pm.state.paused ? '⏹ STOPPED' : '▶️ RUNNING';
  }

  /** This asset's block of the panel (inside <pre>). */
  section(): string {
    const p = this.e.pm.position;
    return (
      `${this.badge}  ${this.stateText()}\n` +
      `  Lots  ${this.lotsText()}` +
      (this.pendingLots !== null ? `\n  New   ${plural(this.pendingLots)} (press Apply)` : '') +
      `\n  Pos   ${p ? `${p.direction} ${p.future.size}x ${p.future.symbol}${p.option ? ` + ${p.option.size}x ${p.option.symbol}` : ''}` : 'flat'}`
    );
  }

  buttons(): Buttons {
    const a = this.asset;
    const shown = this.pendingLots ?? this.e.cfg.ST_CONTRACTS;
    const rows: Buttons = [
      [
        [`▶️ Start ${a}`, `${a}:start`],
        [`⏹ Stop ${a}`, `${a}:stop`],
      ],
      [
        ['➖', `${a}:lots:-`],
        [`📦 ${a} ${plural(shown)}`, 'noop'],
        ['➕', `${a}:lots:+`],
      ],
    ];
    if (this.pendingLots !== null) {
      rows.push([
        [`✅ Apply ${a} ${plural(this.pendingLots)}`, `${a}:lots:apply`],
        ['✖ Cancel', `${a}:lots:cancel`],
      ]);
    }
    return rows;
  }

  /**
   * ➖ / ➕: the lots shown on the panel, not applied yet. Steps grow with the size (1 below 10, then 5,
   * 10, 50), so gold's hundreds of lots are a few presses away. Returns the new number.
   */
  stepLots(direction: 1 | -1): number {
    const { cfg } = this.e;
    const cur = this.pendingLots ?? cfg.ST_CONTRACTS;
    const at = direction > 0 ? cur : cur - 1;
    const step = at < 10 ? 1 : at < 50 ? 5 : at < 200 ? 10 : 50;
    const next = Math.min(cfg.TG_MAX_LOTS, Math.max(1, cur + direction * step));
    this.pendingLots = next === cfg.ST_CONTRACTS ? null : next;
    return next;
  }

  stopPrompt(): string {
    const p = this.e.pm.position;
    return p
      ? `⏹ <b>Stop ${this.badge}?</b>\nThis closes the open <b>${p.direction}</b> now (option, future and the Delta stop) and opens nothing on ${this.asset} until you press Start.`
      : `⏹ <b>Stop ${this.badge}?</b>\nNo position is open. No new ${this.asset} trades until you press Start.`;
  }

  /** The Start question, or null when the asset is already running with a position (nothing to confirm). */
  async startPrompt(): Promise<string> {
    const { pm } = this.e;
    if (pm.position && !pm.state.paused) return `▶️ ${this.badge} is already running with a ${pm.position.direction} position open.`;
    const s = this.e.scheduler();
    const t = s ? await s.exclusive(() => s.currentTrend()) : null;
    const dir =
      t?.trend === 'UP' ? 'LONG (buy future + sell ATM call)' : t?.trend === 'DOWN' ? 'SHORT (sell future + sell ATM put)' : null;
    return (
      `▶️ <b>Start ${this.badge}?</b>\n` +
      (dir
        ? `Supertrend is <b>${t!.trend}</b> → opens <b>${dir}</b> right now with ${this.lotsText()}.`
        : 'Supertrend direction not available yet.')
    );
  }

  get hasPosition(): boolean {
    return !!this.e.pm.position;
  }

  get running(): boolean {
    return !!this.e.pm.position && !this.e.pm.state.paused;
  }

  // ───────────── actions ─────────────

  private async withScheduler<T>(fn: (s: SupertrendScheduler) => Promise<T>): Promise<T | string> {
    const s = this.e.scheduler();
    if (!s) return `⏳ ${this.asset} is still starting — try again in a minute.`;
    return s.exclusive(() => fn(s));
  }

  async stop(): Promise<string> {
    const { pm, notify } = this.e;
    return this.withScheduler(async () => {
      const wasOpen = pm.position?.direction;
      const res = await pm.stopStrategy();
      const text = !res.ok
        ? `⚠️ Closing the ${this.asset} ${wasOpen} FAILED — ${this.asset} HALTED. Check positions on Delta now.`
        : res.closed
          ? `⏹ <b>${this.asset} STOPPED</b> by the owner. The ${wasOpen} position was closed. No new ${this.asset} trades until Start.`
          : `⏹ <b>${this.asset} STOPPED</b> by the owner. No position was open. No new ${this.asset} trades until Start.`;
      await notify.report(text, `Strategy stopped from Telegram (closed: ${res.closed}, ok: ${res.ok})`);
      return text;
    });
  }

  async start(): Promise<string> {
    const { pm, notify } = this.e;
    const a = this.asset;
    return this.withScheduler(async (s) => {
      if (pm.halted) return `⛔ ${a} is HALTED (position mismatch). Fix the positions on Delta and restart the bot.`;
      if (pm.position && !pm.state.paused) return `▶️ ${a} is already running with a ${pm.position.direction} position open.`;
      pm.startStrategy();
      const t = await s.currentTrend();
      if (!t.trend || t.since === null) {
        await notify.report(`▶️ <b>${a} STARTED</b> by the owner. Supertrend not ready yet: the next flip will trade.`, 'Strategy started from Telegram (no trend yet)');
        return `▶️ ${a} started. Supertrend direction not available yet: the next flip will trade.`;
      }
      if (pm.position) {
        await notify.report(`▶️ <b>${a} STARTED</b> by the owner.`, 'Strategy started from Telegram (position already open)');
        return `▶️ ${a} started. A ${pm.position.direction} position is already open.`;
      }
      await notify.report(
        `▶️ <b>${a} STARTED</b> by the owner. Supertrend is ${t.trend}: opening ${t.trend === 'UP' ? 'LONG' : 'SHORT'} now.`,
        `Strategy started from Telegram: entering ${t.trend}`,
      );
      const opened = await pm.enterCurrentTrend(t.trend, t.since, true);
      return opened
        ? `▶️ ${a} started: ${pm.position!.direction} opened.`
        : `▶️ ${a} started, but the entry was skipped (see the alert). The next Supertrend flip will trade.`;
    });
  }

  async applyLots(n: number): Promise<string> {
    const { cfg, pm, notify } = this.e;
    if (!Number.isInteger(n) || n < 1 || n > cfg.TG_MAX_LOTS) {
      return `Lots must be a whole number from 1 to ${cfg.TG_MAX_LOTS}.`;
    }
    return this.withScheduler(async () => {
      const from = cfg.ST_CONTRACTS;
      if (n === from) return `📦 ${this.asset} is already ${this.lotsText(n)}.`;
      setEnvValue(this.envFile, cfg.lotsEnvKey, String(n)); // kept across restarts
      const hadPosition = !!pm.position;
      await pm.setLots(n);
      const p = pm.position;
      const text =
        `📦 <b>${this.asset} lots changed</b> by the owner: ${from} → ${this.lotsText(n)}.` +
        (hadPosition && p
          ? ` Open ${p.direction} now ${p.future.size}x future + ${p.option?.size ?? 0}x option.`
          : ' Used from the next trade.');
      await notify.report(text, `${cfg.lotsEnvKey} ${from} → ${n} from Telegram`);
      return text;
    });
  }

  async status(): Promise<string> {
    const s = this.e.scheduler();
    if (!s) return `⏳ ${this.asset} is still starting — try again in a minute.`;
    try {
      return `<b>${esc(this.badge)}</b> │ ${await s.statusHtml()}`;
    } catch (err) {
      return `⚠️ ${this.asset} status failed: ${esc((err as Error).message)}`;
    }
  }
}

/** The one panel for every asset; routes commands and buttons to the asset they name. */
export class TelegramControl {
  constructor(
    private readonly notify: Notifier,
    readonly assets: AssetControl[],
    private readonly mode: 'paper' | 'live',
  ) {}

  attach(): void {
    this.notify.onControl((e) => this.handle(e));
  }

  private find(asset: string | undefined): AssetControl | undefined {
    return this.assets.find((a) => a.asset === asset?.toUpperCase());
  }

  panelHtml(note?: string): string {
    const names = this.assets.map((a) => a.asset).join(' + ') || 'no asset';
    const lines = [
      `🎛 <b>Strategy control</b> · ${this.mode === 'live' ? 'LIVE (real orders)' : 'PAPER'} · ${names}`,
      this.assets.length
        ? `<pre>${this.assets.map((a) => a.section()).join('\n\n')}</pre>`
        : 'No asset is switched on. Set TRADE_BTC / TRADE_XAUT in .env and restart.',
    ];
    if (note) lines.push(note);
    return lines.join('\n\n');
  }

  panelButtons(): Buttons {
    const both: Buttons =
      this.assets.length > 1
        ? [
            [
              ['▶️ Start BOTH', 'all:start'],
              ['⏹ Stop BOTH', 'all:stop'],
            ],
          ]
        : [];
    return [
      ...both,
      ...this.assets.flatMap((a) => a.buttons()),
      [
        ['📊 Status', 'status'],
        ['🔄 Refresh', 'panel'],
      ],
    ];
  }

  /** Start / Stop every asset at once (one after the other, each under its own lock). */
  private async handleAll(
    action: string,
    show: (note?: string, buttons?: Buttons) => Promise<void>,
    answer: (text?: string) => Promise<void>,
  ): Promise<void> {
    const names = this.assets.map((a) => a.asset).join(' + ');
    switch (action) {
      case 'stop': {
        await answer();
        const open = this.assets.filter((a) => a.hasPosition).map((a) => a.asset);
        await show(
          `⏹ <b>Stop BOTH (${names})?</b>\n` +
            (open.length
              ? `This closes the open ${open.join(' and ')} position${open.length > 1 ? 's' : ''} now (option, future and the Delta stop) and opens nothing until you press Start.`
              : 'No position is open. No new trades until you press Start.'),
          [
            [
              ['✅ Yes, stop BOTH', 'all:stop:yes'],
              ['✖ Cancel', 'panel'],
            ],
          ],
        );
        return;
      }
      case 'stop:yes': {
        await answer('Stopping every asset…');
        const results: string[] = [];
        for (const a of this.assets) results.push(await a.stop());
        await show(results.join('\n'));
        return;
      }
      case 'start': {
        await answer();
        const prompts = await Promise.all(this.assets.map((a) => a.startPrompt()));
        await show(`▶️ <b>Start BOTH (${names})?</b>\n\n${prompts.join('\n\n')}`, [
          [
            ['✅ Yes, start BOTH', 'all:start:yes'],
            ['✖ Cancel', 'panel'],
          ],
        ]);
        return;
      }
      case 'start:yes': {
        await answer('Starting every asset…');
        const results: string[] = [];
        for (const a of this.assets) results.push(await a.start());
        await show(results.join('\n'));
        return;
      }
      default:
        await answer('Unknown button — send /panel');
    }
  }

  private async statusAll(): Promise<string[]> {
    return Promise.all(this.assets.map((a) => a.status()));
  }

  async handle(e: ControlEvent): Promise<void> {
    if (e.kind === 'command') {
      if (e.name === '/lots') {
        const help =
          `Send <code>/lots ASSET N</code>, e.g. <code>/lots ${this.assets[0]?.asset ?? 'BTC'} 2</code> ` +
          `(assets trading: ${this.assets.map((a) => a.asset).join(', ') || 'none'}).`;
        const [x, y] = e.args;
        const target = y !== undefined ? this.find(x) : this.assets.length === 1 ? this.assets[0] : undefined;
        const n = Number(y ?? x);
        if (!target || !(y ?? x) || !Number.isInteger(n)) {
          await this.notify.sendTo(e.chatId, help);
          return;
        }
        await this.notify.sendTo(e.chatId, await target.applyLots(n));
        return;
      }
      if (e.name === '/status') {
        const one = this.find(e.args[0]);
        for (const html of one ? [await one.status()] : await this.statusAll()) await this.notify.sendTo(e.chatId, html);
        return;
      }
      await this.notify.sendTo(e.chatId, this.panelHtml(), this.panelButtons());
      return;
    }

    // Buttons: answer at once (removes the spinner), then act and update the panel.
    const show = (note?: string, buttons = this.panelButtons()) =>
      this.notify.editMessage(e.chatId, e.messageId, this.panelHtml(note), buttons);
    const answer = (text?: string) => this.notify.answerCallback(e.callbackId, text);

    if (e.data === 'noop' || e.data === 'panel') {
      await answer();
      await show();
      return;
    }
    if (e.data === 'status') {
      await answer();
      for (const html of await this.statusAll()) await this.notify.sendTo(e.chatId, html);
      return;
    }

    if (e.data.startsWith('all:')) {
      await this.handleAll(e.data.slice(4), show, answer);
      return;
    }

    const sep = e.data.indexOf(':');
    const a = sep > 0 ? this.find(e.data.slice(0, sep)) : undefined;
    const action = e.data.slice(sep + 1);
    if (!a) {
      await answer('Unknown or old button — send /panel');
      return;
    }
    switch (action) {
      case 'lots:-':
      case 'lots:+': {
        const next = a.stepLots(action === 'lots:+' ? 1 : -1);
        await answer(`${a.asset}: ${plural(next)}`);
        await show();
        return;
      }
      case 'lots:cancel':
        a.pendingLots = null;
        await answer('Cancelled');
        await show();
        return;
      case 'lots:apply': {
        const n = a.pendingLots;
        a.pendingLots = null;
        await answer(n === null ? 'Nothing to apply' : `Applying ${a.asset} ${plural(n)}…`);
        await show(n === null ? undefined : await a.applyLots(n));
        return;
      }
      case 'stop':
        await answer();
        await show(a.stopPrompt(), [
          [
            [`✅ Yes, stop ${a.asset}`, `${a.asset}:stop:yes`],
            ['✖ Cancel', 'panel'],
          ],
        ]);
        return;
      case 'stop:yes':
        await answer(`Stopping ${a.asset}…`);
        await show(await a.stop());
        return;
      case 'start': {
        await answer();
        const prompt = await a.startPrompt();
        await show(
          prompt,
          a.running
            ? this.panelButtons()
            : [
                [
                  [`✅ Yes, start ${a.asset}`, `${a.asset}:start:yes`],
                  ['✖ Cancel', 'panel'],
                ],
              ],
        );
        return;
      }
      case 'start:yes':
        await answer(`Starting ${a.asset}…`);
        await show(await a.start());
        return;
      default:
        await answer('Unknown button — send /panel');
    }
  }
}
