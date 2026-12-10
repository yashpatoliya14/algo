/**
 * npm run test:telegram
 *
 * Checks the Telegram setup from .env and sends one test message:
 *   1. TELEGRAM_BOT_TOKEN is valid (getMe → bot name)
 *   2. Lists chats that messaged the bot (to find a new person's or group's chat ID)
 *   3. A test message reaches EVERY chat in TELEGRAM_CHAT_ID (comma-separated) and every chat that pressed
 *      Start (TG_SUBSCRIBERS_FILE, when TG_OPEN_SUBSCRIBE is on); explains 400 / 403 / 429
 */
import fs from 'node:fs';
import path from 'node:path';
import { baseConfig as config } from '../config/index.js';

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

  // Everyone who recently messaged the bot: this is how you find a new person's (or group's) chat ID.
  // (The running bot reads these itself: then Telegram answers 409 here, and the subscribers file below has them.)
  const upd = await call('getUpdates');
  const seen = new Map<string, string>();
  for (const u of upd.data.result ?? []) {
    const c = u.message?.chat ?? u.channel_post?.chat ?? u.my_chat_member?.chat;
    if (c) seen.set(String(c.id), `${c.type} ${c.username ? '@' + c.username : (c.title ?? c.first_name ?? '')}`);
  }
  const fromEnv = config.TELEGRAM_CHAT_ID.split(',').map((c) => c.trim()).filter(Boolean);
  if (seen.size) {
    console.log('Chats that recently messaged the bot:');
    for (const [id, who] of seen) console.log(`  ${id.padEnd(16)} ${who}${fromEnv.includes(id) ? '   ← in .env' : ''}`);
  }

  // Chats that pressed Start while the bot was running (saved by the bot).
  let subscribers: Record<string, string> = {};
  if (config.TG_OPEN_SUBSCRIBE) {
    try {
      subscribers = JSON.parse(fs.readFileSync(path.resolve(config.TG_SUBSCRIBERS_FILE), 'utf8')).chats ?? {};
    } catch {
      /* none yet */
    }
    const ids = Object.keys(subscribers);
    console.log(ids.length ? 'Subscribed with Start (get every message):' : 'No one has subscribed with Start yet (the bot must be running).');
    for (const id of ids) console.log(`  ${id.padEnd(16)} ${subscribers[id]}`);
  } else {
    console.log('TG_OPEN_SUBSCRIBE is off: only TELEGRAM_CHAT_ID receives messages.');
  }

  const configured = [...new Set([...fromEnv, ...Object.keys(subscribers)])];
  if (!configured.length) {
    done(
      false,
      `No chats yet. Start the bot (npm start) and press Start in @${me.data.result.username}, ` +
        `or put your chat ID in TELEGRAM_CHAT_ID in .env.`,
    );
  }

  let failed = 0;
  for (const chatId of configured) {
    const sent = await call('sendMessage', {
      chat_id: chatId,
      text: `✅ <b>Supertrend</b> — Telegram test OK (${config.MODE.toUpperCase()}). Bot updates will arrive here.`,
      parse_mode: 'HTML',
    });
    const why = sent.data.description ?? '';
    if (sent.status === 200) {
      console.log(`✔ Chat ${chatId}: test message sent`);
      continue;
    }
    failed++;
    if (sent.status === 429) {
      const min = Math.ceil((sent.data.parameters?.retry_after ?? 0) / 60);
      done(false, `Telegram rate limit: sending blocked for about ${min} min (too many messages earlier). Try again later.`);
    }
    if (sent.status === 400) console.log(`✖ Chat ${chatId}: not found (${why}). That person must open @${me.data.result.username} and press Start.`);
    else if (sent.status === 403) console.log(`✖ Chat ${chatId}: the bot can't message them (${why}). They must press Start (or unblock the bot).`);
    else console.log(`✖ Chat ${chatId}: HTTP ${sent.status} ${why}`);
  }
  done(failed === 0, failed ? `${failed} of ${configured.length} chat(s) failed.` : `All ${configured.length} chat(s) OK. Check Telegram.`);
}

main().catch((err) => done(false, `Telegram unreachable: ${(err as Error).message}`));
