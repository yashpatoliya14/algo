/**
 * npm run reset:state — start with a clean trade history.
 *
 * Moves the bot's stored trades and position (ST_STATE_FILE) and the paper account book to
 * data/archive/ with a timestamp; nothing is deleted. Stop the bot first (pm2 stop supertrend-bot),
 * or it writes its state back.
 *
 * Refuses when a position is still open, in the saved state or (with API keys) on Delta, because a
 * bot without its state would not know the position. Close it on Delta first. Bot stop orders left on
 * Delta are cancelled by the bot itself at its next start.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createDeltaBroker } from '../broker/factory.js';
import { config } from '../config/index.js';
import type { SupertrendState } from '../engine/CoveredPositionManager.js';

function fail(msg: string): never {
  console.error(`✖ ${msg}`);
  process.exit(1);
}

async function main() {
  const stateFile = path.resolve(config.ST_STATE_FILE);
  const bookFile = path.join(path.dirname(stateFile), `${path.basename(stateFile, '.json')}-paper-book.json`);

  if (fs.existsSync(stateFile)) {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Partial<SupertrendState>;
    if (state.position) {
      fail(
        `The saved state still has an open ${state.position.direction} position (${state.position.future.symbol}` +
          `${state.position.option ? ` + ${state.position.option.symbol}` : ''}). Close it first (or let the bot close it), then run this again.`,
      );
    }
    console.log(`Saved state: flat, ${state.trades?.length ?? 0} trade(s) in the history.`);
  }

  if (config.hasApiKeys) {
    const optRe = new RegExp(`^[CP]-${config.UNDERLYING}-`);
    const held = (await createDeltaBroker(config).getPositions()).filter(
      (p) => p.symbol === config.ST_FUTURE_SYMBOL || optRe.test(p.symbol),
    );
    if (held.length) {
      fail(`Delta still has open positions: ${held.map((p) => `${p.symbol} ${p.size}`).join(', ')}. Close them first.`);
    }
    console.log(`Delta: no open ${config.ST_FUTURE_SYMBOL} or ${config.UNDERLYING} option positions.`);
  } else {
    console.log('No Delta API keys: the exchange was not checked.');
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archive = path.resolve('data/archive');
  let moved = 0;
  for (const file of [stateFile, bookFile]) {
    if (!fs.existsSync(file)) continue;
    fs.mkdirSync(archive, { recursive: true });
    const to = path.join(archive, `${path.basename(file, '.json')}-${stamp}.json`);
    fs.renameSync(file, to);
    console.log(`Moved ${path.relative(process.cwd(), file)} → ${path.relative(process.cwd(), to)}`);
    moved++;
  }
  console.log(moved ? '✔ Trade history cleared. The bot starts fresh at its next start.' : '✔ Nothing to clear: no stored trades.');
}

main().catch((err) => fail((err as Error).message));
