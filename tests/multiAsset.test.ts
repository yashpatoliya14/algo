import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config/index.js';
import type { CoveredPositionManager } from '../src/engine/CoveredPositionManager.js';
import { AssetControl, TelegramControl } from '../src/engine/telegramControl.js';
import { Notifier } from '../src/utils/notifier.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('config: assets on/off and lots from .env', () => {
  const load = async (env: Record<string, string>) => {
    vi.resetModules(); // the config is read once, when first imported
    // vitest sets MODE=test; the .env values (dotenv) never override what is set here.
    vi.stubEnv('MODE', 'paper');
    for (const k of ['TRADE_BTC', 'TRADE_XAUT', 'LOTS', 'LOTS_BTC', 'LOTS_XAUT', 'XAUT_ST_STOP_BUFFER_POINTS']) vi.stubEnv(k, '');
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    return import('../src/config/index.js');
  };

  it('TRADE_BTC / TRADE_XAUT pick the assets; each has its own lots, symbols, expiry and state file', async () => {
    const m = await load({ TRADE_BTC: 'false', TRADE_XAUT: 'true', LOTS_BTC: '2', LOTS_XAUT: '7' });
    expect(m.enabledConfigs.map((c) => c.ASSET)).toEqual(['XAUT']);
    const { BTC, XAUT } = m.assetConfigs;
    expect(BTC).toMatchObject({ enabled: false, ST_CONTRACTS: 2, ST_FUTURE_SYMBOL: 'BTCUSD', UNDERLYING: 'BTC', EXPIRY_TIME_UTC: '12:00', lotsEnvKey: 'LOTS_BTC' });
    expect(XAUT).toMatchObject({ enabled: true, ST_CONTRACTS: 7, ST_FUTURE_SYMBOL: 'XAUTUSD', UNDERLYING: 'XAUT', EXPIRY_TIME_UTC: '16:00', lotsEnvKey: 'LOTS_XAUT' });
    expect(BTC.ST_STATE_FILE).not.toBe(XAUT.ST_STATE_FILE);
    expect(BTC).not.toBe(XAUT); // lots changed from Telegram on one never touch the other
  });

  it('both on; the old LOTS= still sizes BTC; a prefixed key tunes one asset', async () => {
    const m = await load({ TRADE_BTC: 'true', TRADE_XAUT: 'true', LOTS: '4', XAUT_ST_STOP_BUFFER_POINTS: '3' });
    expect(m.enabledConfigs.map((c) => c.ASSET)).toEqual(['BTC', 'XAUT']);
    expect(m.assetConfigs.BTC.ST_CONTRACTS).toBe(4);
    expect(m.assetConfigs.XAUT.ST_STOP_BUFFER_POINTS).toBe(3);
    expect(m.assetConfigs.BTC.ST_STOP_BUFFER_POINTS).toBe(100);
  });

  it('LOTS_BTC wins over the old LOTS=; bad lots are refused', async () => {
    expect((await load({ LOTS: '4', LOTS_BTC: '6' })).assetConfigs.BTC.ST_CONTRACTS).toBe(6);
    await expect(load({ LOTS_XAUT: '0' })).rejects.toThrow(/XAUT\.LOTS/);
  });
});

describe('Notifier.scoped', () => {
  it('tags the asset on alerts and reports, sharing the same chats', async () => {
    const fetch = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetch);
    const n = new Notifier('T', '42', '[Supertrend]');
    const x = n.scoped('XAUT', '🥇 XAUT');
    await x.error('stop failed');
    await x.report('🟢 <b>LONG Opened</b>', 'opened');
    const texts = fetch.mock.calls.map((c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)).text);
    expect(texts[0]).toContain('[XAUT] stop failed');
    expect(texts[1]).toBe('<b>🥇 XAUT</b> │ 🟢 <b>LONG Opened</b>');
  });
});

describe('Telegram panel with two assets', () => {
  const engine = (asset: 'BTC' | 'XAUT', lots: number) => {
    const cfg = {
      ASSET: asset,
      badge: asset,
      UNDERLYING: asset,
      ST_CONTRACTS: lots,
      BT_CONTRACT_VALUE: 0.001,
      TG_MAX_LOTS: 20,
      lotsEnvKey: `LOTS_${asset}`,
    } as unknown as Config;
    const pm = { position: null, halted: false, state: { paused: asset === 'XAUT' } } as unknown as CoveredPositionManager;
    return new AssetControl({ cfg, notify: new Notifier('', ''), pm, scheduler: () => undefined }, '.env.test-unused');
  };

  const setup = () => {
    const btc = engine('BTC', 1);
    const xaut = engine('XAUT', 2);
    const n = new Notifier('', '');
    const sent: string[] = [];
    vi.spyOn(n, 'sendTo').mockImplementation(async (_c, html) => void sent.push(html));
    vi.spyOn(n, 'editMessage').mockImplementation(async (_c, _m, html) => void sent.push(html));
    vi.spyOn(n, 'answerCallback').mockImplementation(async () => {});
    return { btc, xaut, sent, hub: new TelegramControl(n, [btc, xaut], 'paper') };
  };
  const press = (data: string) => ({ kind: 'button', data, fromId: '1', chatId: '1', messageId: 1, callbackId: 'c' }) as const;

  it('the panel shows each asset with its own state, lots and buttons', () => {
    const { hub } = setup();
    const html = hub.panelHtml();
    expect(html).toContain('BTC + XAUT');
    expect(html).toMatch(/BTC {2}▶️ RUNNING\n {2}Lots {2}1 lot \(0\.001 BTC\)/);
    expect(html).toMatch(/XAUT {2}⏹ STOPPED\n {2}Lots {2}2 lots \(0\.002 XAUT\)/);
    const data = hub.panelButtons().flat().map(([, d]) => d);
    expect(data).toEqual(expect.arrayContaining(['BTC:start', 'BTC:stop', 'BTC:lots:+', 'XAUT:start', 'XAUT:stop', 'XAUT:lots:-', 'status', 'panel']));
  });

  it('➕ on XAUT changes only XAUT; /lots names the asset', async () => {
    const { hub, btc, xaut, sent } = setup();
    await hub.handle(press('XAUT:lots:+'));
    expect(xaut.pendingLots).toBe(3);
    expect(btc.pendingLots).toBeNull();
    const apply = vi.spyOn(xaut, 'applyLots').mockResolvedValue('ok');
    await hub.handle({ kind: 'command', name: '/lots', args: ['xaut', '5'], fromId: '1', chatId: '1' });
    expect(apply).toHaveBeenCalledWith(5);
    await hub.handle({ kind: 'command', name: '/lots', args: ['5'], fromId: '1', chatId: '1' });
    expect(apply).toHaveBeenCalledTimes(1); // two assets: "/lots 5" is ambiguous → help
    expect(sent.at(-1)).toContain('/lots ASSET N');
  });

  it('Start BOTH / Stop BOTH ask first, then act on every asset', async () => {
    const { hub, btc, xaut, sent } = setup();
    const data = hub.panelButtons()[0]!.map(([, d]) => d);
    expect(data).toEqual(['all:start', 'all:stop']);
    const stops = [vi.spyOn(btc, 'stop').mockResolvedValue('BTC stopped'), vi.spyOn(xaut, 'stop').mockResolvedValue('XAUT stopped')];
    await hub.handle(press('all:stop'));
    expect(stops[0]).not.toHaveBeenCalled(); // only the question
    expect(sent.at(-1)).toContain('Stop BOTH (BTC + XAUT)?');
    await hub.handle(press('all:stop:yes'));
    for (const s of stops) expect(s).toHaveBeenCalledTimes(1);
    expect(sent.at(-1)).toContain('BTC stopped\nXAUT stopped');
    const starts = [vi.spyOn(btc, 'start').mockResolvedValue('BTC started'), vi.spyOn(xaut, 'start').mockResolvedValue('XAUT started')];
    vi.spyOn(btc, 'startPrompt').mockResolvedValue('btc?');
    vi.spyOn(xaut, 'startPrompt').mockResolvedValue('xaut?');
    await hub.handle(press('all:start'));
    expect(sent.at(-1)).toContain('Start BOTH (BTC + XAUT)?');
    await hub.handle(press('all:start:yes'));
    for (const s of starts) expect(s).toHaveBeenCalledTimes(1);
  });

  it('a button of an asset that is not trading (or an old one) is refused', async () => {
    const { hub } = setup();
    const n = (hub as unknown as { notify: Notifier }).notify;
    await hub.handle(press('ETH:stop:yes'));
    await hub.handle(press('stop:yes'));
    expect(n.answerCallback).toHaveBeenCalledWith('c', 'Unknown or old button — send /panel');
    expect(n.answerCallback).toHaveBeenCalledTimes(2);
  });
});

describe('lots buttons', () => {
  it('step 1 below 10, then 5, 10, 50; never past the asset cap or below 1', () => {
    const cfg = { ASSET: 'XAUT', ST_CONTRACTS: 8, TG_MAX_LOTS: 500 } as unknown as Config;
    const c = new AssetControl({ cfg, notify: new Notifier('', ''), pm: {} as CoveredPositionManager, scheduler: () => undefined }, '');
    const ups = Array.from({ length: 8 }, () => c.stepLots(1));
    expect(ups).toEqual([9, 10, 15, 20, 25, 30, 35, 40]);
    c.pendingLots = 200;
    expect([c.stepLots(1), c.stepLots(-1), c.stepLots(-1)]).toEqual([250, 200, 190]);
    c.pendingLots = 490;
    expect(c.stepLots(1)).toBe(500);
    c.pendingLots = 10;
    expect([c.stepLots(-1), c.stepLots(1)]).toEqual([9, 10]);
    c.pendingLots = null;
    (cfg as { ST_CONTRACTS: number }).ST_CONTRACTS = 1;
    expect(c.stepLots(-1)).toBe(1);
  });
});
