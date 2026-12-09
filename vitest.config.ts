import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Vitest sets MODE=test; the bot's config only accepts paper|live, so modules that load it would fail.
  test: { include: ['tests/**/*.test.ts'], env: { MODE: 'paper' } },
});
