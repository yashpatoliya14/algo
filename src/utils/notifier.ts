import { logger } from './logger.js';
import { esc, ist } from './telegramFormat.js';

/** The same alert text is sent to Telegram at most once per this period (a failing check repeats every 10 s). */
const ALERT_REPEAT_MS = 30 * 60_000;

/**
 * Logs every event. Telegram (when TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID are set) only gets:
 *  - report(): the formatted messages — bot started, position opened/closed, periodic status
 *  - error():  alerts that need attention (failed orders, HALTED, crash), each text at most once per 30 min
 * info() and warn() are log-only.
 */
export class Notifier {
wh  /** Every chat that receives the messages (TELEGRAM_CHAT_ID may list several, comma-separated). */
  private readonly chatIds: string[];

  constructor(
    private readonly botToken: string,
    chatIds: string,
    private readonly prefix = '[Supertrend]',
  ) {
    this.chatIds = chatIds
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
  }

  /** Telegram answered 429 (flood limit): only log until this time, so the block is not extended. */
  private pausedUntil = 0;
  private readonly lastAlert = new Map<string, number>();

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

  private async telegram(html: string): Promise<void> {
    if (!this.telegramEnabled) return;
    for (const chatId of this.chatIds) await this.sendTo(chatId, html);
  }

  private async sendTo(chatId: string, html: string): Promise<void> {
    if (Date.now() < this.pausedUntil) return;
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
