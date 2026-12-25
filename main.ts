// Grader entry point: `node /bot/main.ts`.
// The protocol shim lives in vendor/makefun-bot.ts (vendored unchanged from the
// kit's sdk/ts); the trading logic is strategy.ts, written for this entry.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const bot = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
