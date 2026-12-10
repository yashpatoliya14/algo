/**
 * npm run reset:state            — start every asset (BTC and XAUT) with a clean trade history
 * npm run reset:state -- XAUT    — only that asset
 *
 * Moves each asset's stored trades and position (its state file) and its paper account book to
 * data/archive/ with a timestamp; nothing is deleted. Stop the bot first (pm2 stop supertrend-bot),
 * or it writes its state back.
 *
 * Refuses (and clears nothing) when a position is still open, in a saved state or (with API keys) on
 * Delta, because a bot without its state would not know the position. Close it on Delta first. Bot
 * stop orders left on Delta are cancelled by the bot itself at its next start.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createDeltaBroker } from '../broker/factory.js';
import { ASSET_NAMES, assetConfigs, baseConfig, configFromArgs, type Config } from '../config/index.js';
import type { SupertrendState } from '../engine/CoveredPositionManager.js';

function fail(msg: string): never {
  console.error(`✖ ${msg}`);
  process.exit(1);
}

const filesOf = (cfg: Config) => {
  const stateFile = path.resolve(cfg.ST_STATE_FILE);
  const bookFile = path.join(path.dirname(stateFile), `${path.basename(stateFile, '.json')}-paper-book.json`);
  return [stateFile, bookFile];
};

/** Refuses when this asset has an open position in its state or on Delta. */
async function checkFlat(cfg: Config): Promise<void> {
  const [stateFile] = filesOf(cfg);
  if (fs.existsSync(stateFile!)) {
    const state = JSON.parse(fs.readFileSync(stateFile!, 'utf8')) as Partial<SupertrendState>;
    if (state.position) {
      fail(
        `${cfg.ASSET}: the saved state still has an open ${state.position.direction} position (${state.position.future.symbol}` +
          `${state.position.option ? ` + ${state.position.option.symbol}` : ''}). Close it first (or let the bot close it), then run this again.`,
      );
    }
    console.log(`${cfg.ASSET}: saved state flat, ${state.trades?.length ?? 0} trade(s) in the history.`);
  }
  if (cfg.hasApiKeys) {
    const optRe = new RegExp(`^[CP]-${cfg.UNDERLYING}-`);
    const held = (await createDeltaBroker(cfg).getPositions()).filter(
      (p) => p.symbol === cfg.ST_FUTURE_SYMBOL || optRe.test(p.symbol),
    );
    if (held.length) {
      fail(`${cfg.ASSET}: Delta still has open positions: ${held.map((p) => `${p.symbol} ${p.size}`).join(', ')}. Close them first.`);
    }
    console.log(`${cfg.ASSET}: Delta has no open ${cfg.ST_FUTURE_SYMBOL} or ${cfg.UNDERLYING} option positions.`);
  }
}

async function main() {
  const one = process.argv.slice(2).some((a) => !a.startsWith('-'));
  const targets = one ? [configFromArgs()] : ASSET_NAMES.map((n) => assetConfigs[n]);
  if (!baseConfig.hasApiKeys) console.log('No Delta API keys: the exchange was not checked.');

  // Check every asset before moving anything.
  for (const cfg of targets) await checkFlat(cfg);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archive = path.resolve('data/archive');
  let moved = 0;
  for (const file of targets.flatMap(filesOf)) {
    if (!fs.existsSync(file)) continue;
    fs.mkdirSync(archive, { recursive: true });
    const to = path.join(archive, `${path.basename(file, '.json')}-${stamp}.json`);
    fs.renameSync(file, to);
    console.log(`Moved ${path.relative(process.cwd(), file)} → ${path.relative(process.cwd(), to)}`);
    moved++;
  }
  const names = targets.map((c) => c.ASSET).join(' + ');
  console.log(moved ? `✔ ${names}: trade history cleared. The bot starts fresh at its next start.` : `✔ ${names}: nothing to clear.`);
}

main().catch((err) => fail((err as Error).message));
