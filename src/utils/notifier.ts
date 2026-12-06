import { logger } from './logger.js';

/** Logs every event; also sends it to Telegram when TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID are set. */
export class Notifier {
  constructor(
    private readonly botToken: string,
    private readonly chatId: string,
    private readonly prefix = '[EMA-Spread]',
  ) {}

  get telegramEnabled(): boolean {
    return this.botToken !== '' && this.chatId !== '';
  }

  async send(level: 'info' | 'warn' | 'error', message: string): Promise<void> {
    logger[level](message);
    if (!this.telegramEnabled) return;
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text: `${this.prefix} ${message}` }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) logger.warn(`Telegram send failed: HTTP ${res.status}`);
    } catch (err) {
      logger.warn(`Telegram send failed: ${(err as Error).message}`);
    }
  }

  info = (m: string) => this.send('info', m);
  warn = (m: string) => this.send('warn', m);
  error = (m: string) => this.send('error', m);
}
