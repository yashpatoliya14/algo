import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Notifier } from '../src/utils/notifier.js';

afterEach(() => vi.unstubAllGlobals());

const sentBodies = (fetch: ReturnType<typeof vi.fn>) =>
  fetch.mock.calls.map((c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)));

describe('Notifier', () => {
  it('errors go to Telegram as a formatted HTML alert', async () => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    await new Notifier('TOKEN', '42', '[Supertrend]').error('stop <failed>');
    const [url] = fetch.mock.calls[0] as unknown as [string];
    expect(url).toBe('https://api.telegram.org/botTOKEN/sendMessage');
    const body = sentBodies(fetch)[0];
    expect(body).toMatchObject({ chat_id: '42', parse_mode: 'HTML' });
    expect(body.text).toContain('🚨 <b>Supertrend Alert</b>');
    expect(body.text).toContain('stop &lt;failed&gt;');
  });

  it('info and warn are log-only; report() is sent as HTML', async () => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    const n = new Notifier('T', '1');
    await n.info('order filled');
    await n.warn('retrying');
    expect(fetch).not.toHaveBeenCalled();
    await n.report('<b>LONG Opened</b>', 'opened');
    expect(sentBodies(fetch)[0]).toMatchObject({ text: '<b>LONG Opened</b>', parse_mode: 'HTML' });
  });

  it('sends to every chat in a comma-separated TELEGRAM_CHAT_ID', async () => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    await new Notifier('T', '111, 222,-1003').report('<b>Status</b>', 'status');
    expect(sentBodies(fetch).map((b) => b.chat_id)).toEqual(['111', '222', '-1003']);
  });

  it('the same alert is sent at most once per 30 minutes', async () => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    const n = new Notifier('T', '1');
    await n.error('Monitor error: fetch failed');
    await n.error('Monitor error: fetch failed');
    await n.error('Something else');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('a Telegram outage never breaks the bot', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))));
    await expect(new Notifier('T', '1').error('hello')).resolves.toBeUndefined();
  });

  it('a long Telegram rate limit pauses sending instead of retrying into it', async () => {
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ ok: false, parameters: { retry_after: 9000 } }), { status: 429 }),
    );
    vi.stubGlobal('fetch', fetch);
    const n = new Notifier('T', '1');
    await n.report('first', 'first');
    await n.report('second', 'second');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a short Telegram rate limit is waited out and the message retried once', async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ parameters: { retry_after: 2 } }), { status: 429 }))
      .mockResolvedValueOnce(new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    const p = new Notifier('T', '1').report('hello', 'hello');
    await vi.advanceTimersByTimeAsync(2000);
    await p;
    vi.useRealTimers();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('without token/chat id it only logs', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await new Notifier('', '').error('x');
    expect(fetch).not.toHaveBeenCalled();
  });

  describe('/start subscriptions', () => {
    const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-')), 'subs.json');
    const update = (id: number, chatId: number, text: string) => ({
      update_id: id,
      message: { chat: { id: chatId, type: 'private', first_name: 'P' + chatId }, text },
    });
    /** fetch mock: getUpdates returns `updates` once, sendMessage succeeds (or `sendStatus`). */
    const telegram = (updates: object[], sendStatus = 200) =>
      vi.fn(async (url: string) =>
        url.endsWith('/getUpdates')
          ? new Response(JSON.stringify({ ok: true, result: updates.splice(0) }))
          : new Response(sendStatus === 200 ? '{}' : JSON.stringify({ description: 'Forbidden: bot was blocked' }), {
              status: sendStatus,
            }),
      );
    const sendsTo = (fetch: ReturnType<typeof vi.fn>) =>
      fetch.mock.calls
        .filter((c) => String(c[0]).endsWith('/sendMessage'))
        .map((c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)).chat_id);

    it('a user who presses Start gets every later message, besides TELEGRAM_CHAT_ID', async () => {
      const fetch = telegram([update(10, 555, '/start')]);
      vi.stubGlobal('fetch', fetch);
      const n = new Notifier('T', '42', '[Supertrend]', { subscribersFile: tmpFile(), openSubscribe: true });
      expect(await n.pollOnce()).toBe(true);
      expect(sendsTo(fetch)).toEqual(['555']); // welcome message
      fetch.mockClear();
      await n.report('<b>LONG Opened</b>', 'opened');
      expect(sendsTo(fetch)).toEqual(['42', '555']);
    });

    it('subscribers survive a restart and the next poll starts after the last update', async () => {
      const file = tmpFile();
      const fetch = telegram([update(7, 555, '/start'), update(8, 666, '/start@MyBot')]);
      vi.stubGlobal('fetch', fetch);
      await new Notifier('T', '', '[S]', { subscribersFile: file, openSubscribe: true }).pollOnce();

      const fetch2 = telegram([]);
      vi.stubGlobal('fetch', fetch2);
      const restarted = new Notifier('T', '', '[S]', { subscribersFile: file, openSubscribe: true });
      expect(restarted.telegramEnabled).toBe(true);
      await restarted.pollOnce();
      const poll = JSON.parse(String((fetch2.mock.calls[0] as unknown as [string, RequestInit])[1].body));
      expect(poll.offset).toBe(9);
      await restarted.report('x', 'x');
      expect(sendsTo(fetch2)).toEqual(['555', '666']);
    });

    it('/stop and blocking the bot unsubscribe; TELEGRAM_CHAT_ID chats always stay', async () => {
      const fetch = telegram([update(1, 555, '/start'), update(2, 666, '/start'), update(3, 555, '/stop'), update(4, 42, '/stop')]);
      vi.stubGlobal('fetch', fetch);
      const n = new Notifier('T', '42', '[S]', { subscribersFile: tmpFile(), openSubscribe: true });
      await n.pollOnce();
      expect(n.chatIds).toEqual(['42', '666']);

      // 666 blocked the bot: Telegram answers 403 and the chat is dropped.
      vi.stubGlobal('fetch', telegram([], 403));
      await n.report('x', 'x');
      expect(n.chatIds).toEqual(['42']);
    });

    it('with TG_OPEN_SUBSCRIBE off, only TELEGRAM_CHAT_ID receives and the bot does not listen', async () => {
      const file = tmpFile();
      fs.writeFileSync(file, JSON.stringify({ chats: { '555': 'private P' }, offset: 3 }));
      const fetch = telegram([]);
      vi.stubGlobal('fetch', fetch);
      const n = new Notifier('T', '42', '[S]', { subscribersFile: file, openSubscribe: false });
      n.listen();
      await n.report('x', 'x');
      expect(fetch.mock.calls.some((c) => String(c[0]).endsWith('/getUpdates'))).toBe(false);
      expect(sendsTo(fetch)).toEqual(['42']);
    });

    it('a failed getUpdates is reported as false and loses no subscriber', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ description: 'Conflict' }), { status: 409 })));
      const n = new Notifier('T', '42', '[S]', { subscribersFile: tmpFile(), openSubscribe: true });
      expect(await n.pollOnce()).toBe(false);
      expect(n.chatIds).toEqual(['42']);
    });
  });
});

describe('owner-only controls', () => {
  const owner = 111, stranger = 999;
  const msg = (id: number, from: number, text: string) => ({
    update_id: id,
    message: { chat: { id: from, type: 'private', first_name: 'U' + from }, from: { id: from }, text },
  });
  const press = (id: number, from: number, data: string) => ({
    update_id: id,
    callback_query: { id: 'cb' + id, from: { id: from }, data, message: { chat: { id: from, type: 'private' }, message_id: 7 } },
  });
  const telegram = (updates: object[]) =>
    vi.fn(async (url: string) =>
      url.endsWith('/getUpdates') ? new Response(JSON.stringify({ ok: true, result: updates.splice(0) })) : new Response('{}'),
    );
  const calls = (fetch: ReturnType<typeof vi.fn>, method: string) =>
    fetch.mock.calls
      .filter((c) => String(c[0]).endsWith('/' + method))
      .map((c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)));

  it('the owner\'s commands and buttons reach the handler', async () => {
    const fetch = telegram([msg(1, owner, '/lots 3'), press(2, owner, 'stop:yes')]);
    vi.stubGlobal('fetch', fetch);
    const n = new Notifier('T', String(owner), '[S]', { adminIds: [String(owner)] });
    const seen: unknown[] = [];
    n.onControl(async (e) => void seen.push(e));
    await n.pollOnce();
    expect(seen).toEqual([
      { kind: 'command', name: '/lots', args: ['3'], fromId: '111', chatId: '111' },
      { kind: 'button', data: 'stop:yes', fromId: '111', chatId: '111', messageId: 7, callbackId: 'cb2' },
    ]);
  });

  it('anyone else is refused: no handler call, a "only the owner" reply', async () => {
    const fetch = telegram([msg(1, stranger, '/lots 50'), press(2, stranger, 'stop:yes'), msg(3, stranger, '/panel')]);
    vi.stubGlobal('fetch', fetch);
    const n = new Notifier('T', String(owner), '[S]', { adminIds: [String(owner)], openSubscribe: true });
    const handler = vi.fn(async () => {});
    n.onControl(handler);
    await n.pollOnce();
    expect(handler).not.toHaveBeenCalled();
    expect(calls(fetch, 'sendMessage').map((b) => b.text)).toEqual([
      expect.stringContaining('Only the owner'),
      expect.stringContaining('Only the owner'),
    ]);
    expect(calls(fetch, 'answerCallbackQuery')[0]).toMatchObject({ callback_query_id: 'cb2', show_alert: true });
  });

  it('only in the owner\'s private chat: in a group even the owner is refused', async () => {
    const group = -100;
    const fetch = telegram([
      { update_id: 1, callback_query: { id: 'a', from: { id: stranger }, data: 'all:stop:yes', message: { chat: { id: group, type: 'group' }, message_id: 1 } } },
      { update_id: 2, callback_query: { id: 'b', from: { id: owner }, data: 'all:stop:yes', message: { chat: { id: group, type: 'group' }, message_id: 1 } } },
      { update_id: 3, message: { chat: { id: group, type: 'group', title: 'G' }, from: { id: owner }, text: '/panel' } },
      { update_id: 4, callback_query: { id: 'c', from: { id: owner }, data: 'all:stop:yes', message: { chat: { id: owner, type: 'private' }, message_id: 2 } } },
    ]);
    vi.stubGlobal('fetch', fetch);
    const n = new Notifier('T', String(group), '[S]', { adminIds: [String(owner)] });
    const handler = vi.fn(async () => {});
    n.onControl(handler);
    await n.pollOnce();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]).toEqual([expect.objectContaining({ fromId: '111', chatId: '111', data: 'all:stop:yes' })]);
    expect(calls(fetch, 'answerCallbackQuery').map((b) => b.text)).toEqual([
      expect.stringContaining('Only the owner'),
      expect.stringContaining('private chat'),
    ]);
    expect(calls(fetch, 'sendMessage').map((b) => b.text)).toEqual([expect.stringContaining('private chat')]);
  });

  it('the owner\'s /start subscribes and opens the control panel', async () => {
    const fetch = telegram([msg(1, owner, '/start')]);
    vi.stubGlobal('fetch', fetch);
    const n = new Notifier('T', '', '[S]', { adminIds: [String(owner)], openSubscribe: true });
    const handler = vi.fn(async () => {});
    n.onControl(handler);
    await n.pollOnce();
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ kind: 'command', name: '/panel' }));
  });
});
