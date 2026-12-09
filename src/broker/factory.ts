import path from 'node:path';
import type { Config } from '../config/index.js';
import { DeltaBroker } from './delta/DeltaBroker.js';
import { DeltaClient } from './delta/DeltaClient.js';
import type { IBroker } from './IBroker.js';
import { PaperBroker } from './PaperBroker.js';

export function createDeltaBroker(cfg: Config): DeltaBroker {
  const client = new DeltaClient(cfg.deltaBaseUrl, cfg.DELTA_API_KEY, cfg.DELTA_API_SECRET);
  return new DeltaBroker(client, cfg.EXPIRY_TIME_UTC);
}

/**
 * paper → Delta market data + simulated fills;  live → real Delta orders.
 * Each bot passes its own state file so two paper bots never share one simulated book.
 */
export function createBroker(cfg: Config, stateFile = cfg.STATE_FILE): IBroker {
  const delta = createDeltaBroker(cfg);
  if (cfg.MODE === 'live') {
    if (!cfg.hasApiKeys) throw new Error('MODE=live requires DELTA_API_KEY and DELTA_API_SECRET in .env');
    return delta;
  }
  const dir = path.dirname(path.resolve(stateFile));
  const bookFile =
    stateFile === cfg.STATE_FILE
      ? path.join(dir, 'paper-book.json')
      : path.join(dir, `${path.basename(stateFile, '.json')}-paper-book.json`);
  return new PaperBroker(delta, bookFile, cfg.PAPER_START_BALANCE);
}
