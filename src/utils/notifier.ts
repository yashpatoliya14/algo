import fs from 'node:fs';
import path from 'node:path';
import { logger } from './logger.js';
import { esc, ist } from './telegramFormat.js';

/** The same alert text is sent to Telegram at most once per this period (a failing check repeats every 10 s). */
const ALERT_REPEAT_MS = 30 * 60_000;
/** getUpdates long-poll length; Telegram answers at once when a message arrives. */
const POLL_TIMEOUT_SEC = 30;
/** Wait after a failed getUpdates before asking again. */
const POLL_RETRY_MS = 15_000;

export interface NotifierOptions {
  /** JSON file that keeps the chats that pressed Start (and the getUpdates offset) across restarts. */
  subscribersFile?: string;
  /** true = anyone who presses Start (or sends /start) gets every message; false = only TELEGRAM_CHAT_ID. */
  openSubscribe?: boolean;
  /** Telegram user IDs allowed to control the strategy (buttons, /lots). Everyone else only receives messages. */
  adminIds?: string[];
}

/** A command or button press from an admin, handed to onControl(). */
export type ControlEvent =
  | { kind: 'command'; name: string; args: string[]; fromId: string; chatId: string }
  | { kind: 'button'; data: string; fromId: string; chatId: string; messageId: number; callbackId: string };

/** Inline keyboard: rows of [label, callback data]. */
export type Buttons = [string, string][][];

/** Commands only the admin may send (any other text is ignored). */
const CONTROL_COMMANDS = new Set(['/panel', '/menu', '/lots', '/status']);

interface SubscriberFile {
  chats: Record<string, string>; // chat id → who (for the log / test:telegram)
  offset: number; // next getUpdates offset, so a restart does not re-read old /start messages
}

type TgChat = { id: number; type: string; username?: string; title?: string; first_name?: string };
type TgUpdate = {
  update_id: number;
  message?: { chat: TgChat; text?: string; from?: { id: number } };
  my_chat_member?: { chat: TgChat; new_chat_member?: { status?: string } };
  callback_query?: { id: string; from: { id: number }; data?: string; message?: { chat: TgChat; message_id: number } };
};

const keyboard = (b?: Buttons) =>
  b ? { inline_keyboard: b.map((row) => row.map(([text, data]) => ({ text, callback_data: data }))) } : undefined;

/** Control works only in the owner's own private chat with the bot, never in a group or channel. */
const isPrivateWith = (chat: TgChat, userId: string | number) => chat.type === 'private' && String(chat.id) === String(userId);
const PRIVATE_ONLY = '🔒 The strategy can only be controlled from your private chat with the bot. Open the bot and send /panel there.';

const who = (c: TgChat) => `${c.type} ${c.username ? '@' + c.username : (c.title ?? c.first_name ?? '')}`.trim();

/**
 * Logs every event. Telegram (when TELEGRAM_BOT_TOKEN is set) only gets:
 *  - report(): the formatted messages — bot started, position opened/closed, periodic status
 *  - error():  alerts that need attention (failed orders, HALTED, crash), each text at most once per 30 min
 * info() and warn() are log-only.
 *
 * Messages go to every chat in TELEGRAM_CHAT_ID plus, with openSubscribe, every chat that pressed Start
 * on the bot (listen() reads /start and /stop; the chats are kept in subscribersFile).
 */
export class Notifier {
  /** Chats from TELEGRAM_CHAT_ID (comma-separated): always receive, /stop does not remove them. */
  private readonly fixedChatIds: string[];
  private readonly subscribersFile?: string;
  private readonly openSubscribe: boolean;
  private subs: SubscriberFile = { chats: {}, offset: 0 };
  private listening = false;
  private pollAbort?: AbortController;
  private readonly adminIds: Set<string>;
  private controlHandler?: (e: ControlEvent) => Promise<void>;

  constructor(
    private readonly botToken: string,
    chatIds: string,
    private readonly prefix = '[Supertrend]',
    opts: NotifierOptions = {},
  ) {
    this.fixedChatIds = chatIds
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    this.subscribersFile = opts.subscribersFile;
    this.openSubscribe = opts.openSubscribe ?? false;
    this.adminIds = new Set((opts.adminIds ?? []).map(String).filter(Boolean));
    this.loadSubscribers();
  }

  /** Telegram answered 429 (flood limit): only log until this time, so the block is not extended. */
  private pausedUntil = 0;
  private readonly lastAlert = new Map<string, number>();

  /** Every chat a message goes to: TELEGRAM_CHAT_ID first, then the subscribers. */
  get chatIds(): string[] {
    const subs = this.openSubscribe ? Object.keys(this.subs.chats) : [];
    return [...new Set([...this.fixedChatIds, ...subs])];
  }

  get telegramEnabled(): boolean {
    return this.botToken !== '' && this.chatIds.length > 0;
  }

  async send(level: 'info' | 'warn' | 'error', message: string): Promise<void> {
    logger[level](message);
    if (level !== 'error') return;
    const now = Date.now();
    if (now - (this.lastAlert.get(message) ?? -Infinity) < ALERT_REPEAT_MS) return;
    this.lastAlert.set(message, now);
    const name = this.prefix.replace(/^\[|\]$/g, '');
    await this.telegram(`🚨 <b>${esc(name)} Alert</b>\n\n${esc(message)}\n\n<i>${ist(now)}</i>`);
  }

  /** A formatted Telegram message (HTML); `logText` goes to the log. */
  async report(html: string, logText: string): Promise<void> {
    logger.info(logText);
    await this.telegram(html);
  }

  /**
   * The same notifier, with every log line, alert and report marked with `tag` (e.g. "BTC"), for one
   * asset's engine. Shares the chats, subscribers and controls of this one.
   */
  scoped(tag: string, badge = tag): Notifier {
    const parent = this;
    const s = Object.create(this) as Notifier;
    s.send = (level, message) => parent.send(level, `[${tag}] ${message}`);
    s.info = (m) => s.send('info', m);
    s.warn = (m) => s.send('warn', m);
    s.error = (m) => s.send('error', m);
    s.report = (html, logText) => parent.report(`<b>${esc(badge)}</b> │ ${html}`, `[${tag}] ${logText}`);
    return s;
  }

  // ───────── /start subscriptions and admin controls ─────────

  /** Receives the admin's commands and button presses (others are refused before this is called). */
  onControl(handler: (e: ControlEvent) => Promise<void>): void {
    this.controlHandler = handler;
  }

  isAdmin(userId: string | number): boolean {
    return this.adminIds.has(String(userId));
  }

  /**
   * Starts reading the bot's messages in the background: /start subscribes a chat, /stop unsubscribes it,
   * and the admin's commands and buttons go to onControl().
   */
  listen(): void {
    if (!this.botToken || (!this.openSubscribe && this.adminIds.size === 0) || this.listening) return;
    this.listening = true;
    void (async () => {
      while (this.listening) {
        const ok = await this.pollOnce(POLL_TIMEOUT_SEC);
        if (!ok && this.listening) await new Promise((r) => setTimeout(r, POLL_RETRY_MS));
      }
    })();
  }

  stopListening(): void {
    this.listening = false;
    this.pollAbort?.abort();
  }

  /** One getUpdates call; handles /start, /stop and block/unblock. false = the call failed. */
  async pollOnce(timeoutSec = 0): Promise<boolean> {
    const abort = new AbortController();
    this.pollAbort = abort;
    const timer = setTimeout(() => abort.abort(new Error('getUpdates timed out')), (timeoutSec + 15) * 1000);
    let updates: TgUpdate[];
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/getUpdates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          offset: this.subs.offset,
          timeout: timeoutSec,
          allowed_updates: ['message', 'my_chat_member', 'callback_query'],
        }),
        signal: abort.signal,
      });
      const body = (await res.json().catch(() => ({}))) as { result?: TgUpdate[]; description?: string };
      if (!res.ok) {
        // 409 = a webhook is set on this bot, or another program is reading its updates.
        logger.warn(`Telegram getUpdates failed: HTTP ${res.status} ${body.description ?? ''} (/start subscriptions paused)`);
        return false;
      }
      updates = body.result ?? [];
    } catch (err) {
      if (this.listening) logger.warn(`Telegram getUpdates failed: ${(err as Error).message}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
    if (!updates.length) return true;

    for (const u of updates) await this.handleUpdate(u);
    this.subs.offset = Math.max(...updates.map((u) => u.update_id)) + 1;
    this.saveSubscribers();
    return true;
  }

  private async handleUpdate(u: TgUpdate): Promise<void> {
    const cq = u.callback_query;
    if (cq) {
      const chatId = String(cq.message?.chat.id ?? cq.from.id);
      if (!this.isAdmin(cq.from.id) || !cq.message) {
        logger.warn(`Telegram: button "${cq.data ?? ''}" from user ${cq.from.id} refused (not an admin)`);
        await this.answerCallback(cq.id, '⛔ Only the owner can control the strategy.', true);
        return;
      }
      if (!isPrivateWith(cq.message.chat, cq.from.id)) {
        logger.warn(`Telegram: button "${cq.data ?? ''}" from the owner refused (not in the private chat)`);
        await this.answerCallback(cq.id, PRIVATE_ONLY, true);
        return;
      }
      if (!this.controlHandler) {
        await this.answerCallback(cq.id, '⏳ The bot is still starting — try again in a minute.', true);
        return;
      }
      await this.runControl({
        kind: 'button',
        data: cq.data ?? '',
        fromId: String(cq.from.id),
        chatId,
        messageId: cq.message.message_id,
        callbackId: cq.id,
      });
      return;
    }
    if (u.message) {
      const chat = u.message.chat;
      const words = (u.message.text ?? '').trim().split(/\s+/);
      const cmd = words[0]?.replace(/@\w+$/, '').toLowerCase() ?? '';
      const fromId = String(u.message.from?.id ?? chat.id);
      const admin = this.isAdmin(fromId);
      if (CONTROL_COMMANDS.has(cmd)) {
        if (!admin) {
          logger.warn(`Telegram: ${cmd} from user ${fromId} refused (not an admin)`);
          await this.sendTo(String(chat.id), '⛔ Only the owner can control the strategy. You will keep receiving the updates.');
          return;
        }
        if (!isPrivateWith(chat, fromId)) {
          logger.warn(`Telegram: ${cmd} from the owner refused (not in the private chat)`);
          await this.sendTo(String(chat.id), PRIVATE_ONLY);
          return;
        }
        if (!this.controlHandler) {
          await this.sendTo(String(chat.id), '⏳ The bot is still starting — try again in a minute.');
          return;
        }
        await this.runControl({ kind: 'command', name: cmd, args: words.slice(1), fromId, chatId: String(chat.id) });
        return;
      }
      if (cmd === '/start') {
        if (this.openSubscribe || this.fixedChatIds.includes(String(chat.id))) {
          const isNew = this.openSubscribe ? this.subscribe(chat) : false;
          await this.sendTo(
            String(chat.id),
            isNew
              ? '✅ <b>Subscribed</b> to Supertrend bot updates (start, trades, status, alerts).\nSend /stop to unsubscribe.'
              : '✅ You are subscribed. Send /stop to unsubscribe.',
          );
        }
        // The owner also gets the control panel.
        if (admin && isPrivateWith(chat, fromId) && this.controlHandler) {
          await this.runControl({ kind: 'command', name: '/panel', args: [], fromId, chatId: String(chat.id) });
        }
      } else if (cmd === '/stop') {
        this.unsubscribe(String(chat.id), 'sent /stop');
        const fixed = this.fixedChatIds.includes(String(chat.id));
        await this.sendTo(
          String(chat.id),
          fixed
            ? 'ℹ️ This chat is set in TELEGRAM_CHAT_ID on the server, so it keeps receiving updates.'
            : '👋 Unsubscribed. Send /start to subscribe again.',
        );
      }
      return;
    }
    const m = u.my_chat_member;
    if (m) {
      const status = m.new_chat_member?.status;
      if (status === 'kicked' || status === 'left') this.unsubscribe(String(m.chat.id), `bot ${status}`);
      // Bot added to a group/channel: that group gets the updates too.
      else if ((status === 'member' || status === 'administrator') && m.chat.type !== 'private') this.subscribe(m.chat);
    }
  }

  /** true = the chat was not subscribed before. */
  private subscribe(chat: TgChat): boolean {
    const id = String(chat.id);
    const isNew = !(id in this.subs.chats);
    this.subs.chats[id] = who(chat);
    if (isNew) {
      logger.info(`Telegram: chat ${id} (${who(chat)}) subscribed`);
      this.saveSubscribers();
    }
    return isNew;
  }

  private unsubscribe(id: string, why: string): void {
    if (!(id in this.subs.chats)) return;
    delete this.subs.chats[id];
    logger.info(`Telegram: chat ${id} unsubscribed (${why})`);
    this.saveSubscribers();
  }

  private loadSubscribers(): void {
    if (!this.subscribersFile) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.subscribersFile, 'utf8')) as Partial<SubscriberFile>;
      this.subs = { chats: data.chats ?? {}, offset: data.offset ?? 0 };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn(`Telegram subscribers file ${this.subscribersFile} unreadable: ${(err as Error).message}`);
      }
    }
  }

  private saveSubscribers(): void {
    if (!this.subscribersFile) return;
    try {
      fs.mkdirSync(path.dirname(this.subscribersFile), { recursive: true });
      const tmp = `${this.subscribersFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.subs, null, 2));
      fs.renameSync(tmp, this.subscribersFile);
    } catch (err) {
      logger.warn(`Telegram subscribers file not saved: ${(err as Error).message}`);
    }
  }

  private async runControl(e: ControlEvent): Promise<void> {
    try {
      await this.controlHandler!(e);
    } catch (err) {
      logger.error(`Telegram control "${e.kind === 'button' ? e.data : e.name}" failed: ${(err as Error).message}`);
      await this.sendTo(e.chatId, `⚠️ Failed: ${esc((err as Error).message)}`);
    }
  }

  // ───────── sending ─────────

  /** Removes the "loading" state of a pressed button; `alert` shows the text as a pop-up. */
  async answerCallback(callbackId: string, text?: string, alert = false): Promise<void> {
    await this.api('answerCallbackQuery', { callback_query_id: callbackId, text, show_alert: alert });
  }

  /** Replaces the text and buttons of a message the bot sent (the control panel). */
  async editMessage(chatId: string, messageId: number, html: string, buttons?: Buttons): Promise<void> {
    await this.api('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: html,
      parse_mode: 'HTML',
      reply_markup: keyboard(buttons),
      link_preview_options: { is_disabled: true },
    });
  }

  private async api(method: string, body: Record<string, unknown>): Promise<void> {
    if (!this.botToken) return;
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const b = (await res.json().catch(() => ({}))) as { description?: string };
        // "message is not modified" = the panel already shows this: harmless.
        if (!/not modified/.test(b.description ?? '')) logger.warn(`Telegram ${method} failed: HTTP ${res.status} ${b.description ?? ''}`);
      }
    } catch (err) {
      logger.warn(`Telegram ${method} failed: ${(err as Error).message}`);
    }
  }

  private async telegram(html: string): Promise<void> {
    if (!this.telegramEnabled) return;
    for (const chatId of this.chatIds) await this.sendTo(chatId, html);
  }

  /** Sends to one chat only (replies to the admin), optionally with buttons. */
  async sendTo(chatId: string, html: string, buttons?: Buttons): Promise<void> {
    if (!this.botToken || Date.now() < this.pausedUntil) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: html,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            reply_markup: keyboard(buttons),
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return;
        if (res.status !== 429) {
          const body = (await res.json().catch(() => ({}))) as { description?: string };
          logger.warn(`Telegram send to chat ${chatId} failed: HTTP ${res.status} ${body.description ?? ''}`);
          // 403 = they blocked the bot / removed it from the group: stop sending to a subscriber.
          if (res.status === 403) this.unsubscribe(chatId, 'bot blocked or removed');
          return;
        }
        const body = (await res.json().catch(() => ({}))) as { parameters?: { retry_after?: number } };
        const waitSec = body.parameters?.retry_after ?? 5;
        if (attempt === 0 && waitSec <= 30) {
          await new Promise((r) => setTimeout(r, waitSec * 1000)); // short limit: wait, retry once
          continue;
        }
        this.pausedUntil = Date.now() + waitSec * 1000;
        logger.warn(`Telegram rate limit: sending paused for ${Math.ceil(waitSec / 60)} min (messages are still logged)`);
        return;
      } catch (err) {
        logger.warn(`Telegram send failed: ${(err as Error).message}`);
        return;
      }
    }
  }

  info = (m: string) => this.send('info', m);
  warn = (m: string) => this.send('warn', m);
  error = (m: string) => this.send('error', m);
}
