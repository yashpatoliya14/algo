import { logger } from './logger.js';

const ICON = { info: 'ℹ️', warn: '⚠️', error: '🚨' } as const;

/** Logs every event; also sends it to Telegram when TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID are set. */
export class Notifier {
  constructor(
    private readonly botToken: string,
    private readonly chatId: string,
    private readonly prefix = '[Supertrend]',
  ) {}

  /** Telegram answered 429 (flood limit): only log until this time, so the block is not extended. */
  private pausedUntil = 0;

  get telegramEnabled(): boolean {
    return this.botToken !== '' && this.chatId !== '';
  }

  async send(level: 'info' | 'warn' | 'error', message: string): Promise<void> {
    logger[level](message);
    if (!this.telegramEnabled || Date.now() < this.pausedUntil) return;
    const text = `${ICON[level]} ${this.prefix} ${message}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: this.chatId, text }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return;
        if (res.status !== 429) {
          logger.warn(`Telegram send failed: HTTP ${res.status}`);
          return;
        }
        const body = (await res.json().catch(() => ({}))) as { parameters?: { retry_after?: number } };
        const waitSec = body.parameters?.retry_after ?? 5;
        if (attempt === 0 && waitSec <= 30) {
          await new Promise((r) => setTimeout(r, waitSec * 1000)); // short limit: wait, retry once
          continue;
        }
        this.pausedUntil = Date.now() + waitSec * 1000;
        logger.warn(
          `Telegram rate limit: sending paused for ${Math.ceil(waitSec / 60)} min (messages are still logged)`,
        );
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
