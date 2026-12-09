/**
 * npm run test:telegram
 *
 * Checks the Telegram setup from .env and sends one test message:
 *   1. TELEGRAM_BOT_TOKEN is valid (getMe → bot name)
 *   2. TELEGRAM_CHAT_ID is set (if not, lists chat IDs of people who messaged the bot)
 *   3. A test message reaches the chat (explains 400 / 403 / 429 errors)
 */
import { config } from '../config/index.js';

const API = `https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}`;

async function call(method: string, body?: object): Promise<{ status: number; data: any }> {
  const res = await fetch(`${API}/${method}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function done(ok: boolean, msg: string): never {
  console.log(`${ok ? '✔' : '✖'} ${msg}`);
  process.exit(ok ? 0 : 1);
}

async function main() {
  console.log('Telegram check\n');
  if (!config.TELEGRAM_BOT_TOKEN) done(false, 'TELEGRAM_BOT_TOKEN is empty in .env (create a bot with @BotFather).');

  const me = await call('getMe');
  if (me.status !== 200) done(false, `Token rejected (HTTP ${me.status}: ${me.data.description ?? ''}). Copy it again from @BotFather.`);
  console.log(`✔ Token OK — bot @${me.data.result.username}`);

  if (!config.TELEGRAM_CHAT_ID) {
    const upd = await call('getUpdates');
    const chats = new Map<string, string>();
    for (const u of upd.data.result ?? []) {
      const c = u.message?.chat ?? u.channel_post?.chat;
      if (c) chats.set(String(c.id), c.username ?? c.title ?? c.first_name ?? '');
    }
    if (!chats.size) done(false, `TELEGRAM_CHAT_ID is empty. Send any message to @${me.data.result.username}, then run this again.`);
    console.log('Chats that messaged the bot:');
    for (const [id, name] of chats) console.log(`  ${id}  ${name}`);
    done(false, 'Put your chat ID in .env as TELEGRAM_CHAT_ID, then run this again.');
  }

  const sent = await call('sendMessage', {
    chat_id: config.TELEGRAM_CHAT_ID,
    text: `ℹ️ [Supertrend] Telegram test OK (${config.MODE} mode). Bot updates will arrive here.`,
  });
  if (sent.status === 200) done(true, `Test message sent to chat ${config.TELEGRAM_CHAT_ID}. Check Telegram.`);
  const why = sent.data.description ?? '';
  if (sent.status === 429) {
    const min = Math.ceil((sent.data.parameters?.retry_after ?? 0) / 60);
    done(false, `Telegram rate limit: sending blocked for about ${min} min (too many messages earlier). Try again later.`);
  }
  if (sent.status === 400) done(false, `Chat not found (${why}). Check TELEGRAM_CHAT_ID and send /start to the bot.`);
  if (sent.status === 403) done(false, `The bot can't message you (${why}). Open the bot in Telegram and press Start.`);
  done(false, `Send failed: HTTP ${sent.status} ${why}`);
}

main().catch((err) => done(false, `Telegram unreachable: ${(err as Error).message}`));
