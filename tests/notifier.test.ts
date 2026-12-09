import { afterEach, describe, expect, it, vi } from 'vitest';
import { Notifier } from '../src/utils/notifier.js';

afterEach(() => vi.unstubAllGlobals());

describe('Notifier', () => {
  it('sends to Telegram with a level icon and the bot label', async () => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    await new Notifier('TOKEN', '42', '[Supertrend]').error('stop failed');
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.telegram.org/botTOKEN/sendMessage');
    expect(JSON.parse(String(init.body))).toEqual({ chat_id: '42', text: '🚨 [Supertrend] stop failed' });
  });

  it('a Telegram outage never breaks the bot', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))));
    await expect(new Notifier('T', '1').info('hello')).resolves.toBeUndefined();
  });

  it('a long Telegram rate limit pauses sending instead of retrying into it', async () => {
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ ok: false, parameters: { retry_after: 9000 } }), { status: 429 }),
    );
    vi.stubGlobal('fetch', fetch);
    const n = new Notifier('T', '1');
    await n.info('first');
    await n.info('second');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a short Telegram rate limit is waited out and the message retried once', async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ parameters: { retry_after: 2 } }), { status: 429 }))
      .mockResolvedValueOnce(new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    const p = new Notifier('T', '1').info('hello');
    await vi.advanceTimersByTimeAsync(2000);
    await p;
    vi.useRealTimers();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('without token/chat id it only logs', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await new Notifier('', '').warn('x');
    expect(fetch).not.toHaveBeenCalled();
  });
});
