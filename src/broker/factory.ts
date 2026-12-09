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

/** paper → Delta market data + simulated fills;  live → real Delta orders. */
export function createBroker(cfg: Config): IBroker {
  const delta = createDeltaBroker(cfg);
  if (cfg.MODE === 'live') {
    if (!cfg.hasApiKeys) throw new Error('MODE=live requires DELTA_API_KEY and DELTA_API_SECRET in .env');
    return delta;
  }
  // The simulated book sits next to the state file, e.g. data/supertrend-state-paper-book.json
  const stateFile = path.resolve(cfg.ST_STATE_FILE);
  const bookFile = path.join(path.dirname(stateFile), `${path.basename(stateFile, '.json')}-paper-book.json`);
  return new PaperBroker(delta, bookFile, cfg.PAPER_START_BALANCE);
}
