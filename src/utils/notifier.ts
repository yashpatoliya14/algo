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
}

interface SubscriberFile {
  chats: Record<string, string>; // chat id → who (for the log / test:telegram)
  offset: number; // next getUpdates offset, so a restart does not re-read old /start messages
}

type TgChat = { id: number; type: string; username?: string; title?: string; first_name?: string };
type TgUpdate = {
  update_id: number;
  message?: { chat: TgChat; text?: string };
  my_chat_member?: { chat: TgChat; new_chat_member?: { status?: string } };
};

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

  // ───────── /start subscriptions ─────────

  /** Starts reading the bot's messages in the background: /start subscribes a chat, /stop unsubscribes it. */
  listen(): void {
    if (!this.botToken || !this.openSubscribe || this.listening) return;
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
          allowed_updates: ['message', 'my_chat_member'],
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
    if (u.message) {
      const chat = u.message.chat;
      const cmd = (u.message.text ?? '').trim().split(/\s+/)[0]?.replace(/@\w+$/, '').toLowerCase();
      if (cmd === '/start') {
        const isNew = this.subscribe(chat);
        await this.sendTo(
          String(chat.id),
          isNew
            ? '✅ <b>Subscribed</b> to Supertrend bot updates (start, trades, status, alerts).\nSend /stop to unsubscribe.'
            : '✅ You are already subscribed. Send /stop to unsubscribe.',
        );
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

  // ───────── sending ─────────

  private async telegram(html: string): Promise<void> {
    if (!this.telegramEnabled) return;
    for (const chatId of this.chatIds) await this.sendTo(chatId, html);
  }

  private async sendTo(chatId: string, html: string): Promise<void> {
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
