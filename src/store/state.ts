import fs from 'node:fs';
import path from 'node:path';
import type { Signal, SpreadPosition, TradeRecord } from '../types.js';

export interface BotState {
  position: SpreadPosition | null;
  /** Open time (unix sec) of the last candle the signal engine processed. */
  lastProcessedCandle: number | null;
  lastSignal: Signal | null;
  trades: TradeRecord[];
}

const EMPTY: BotState = { position: null, lastProcessedCandle: null, lastSignal: null, trades: [] };

/** JSON file persistence with atomic writes (write temp file, then rename). */
export class StateStore {
  constructor(private readonly file: string) {}

  load(): BotState {
    try {
      return { ...EMPTY, ...(JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<BotState>) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(EMPTY);
      throw new Error(`State file ${this.file} is unreadable: ${(err as Error).message}`);
    }
  }

  save(state: BotState): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, this.file);
  }
}
