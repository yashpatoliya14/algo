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
});
