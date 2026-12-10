/**
 * npm run test:stop-order — TESTNET ONLY. Checks that Delta accepts the bot's exchange stop:
 * opens 1 contract of the future, places a reduce-only stop-market below it, reads it, edits it,
 * cancels it, then closes the contract. Refuses to run unless DELTA_ENV=testnet.
 */
import { configFromArgs } from '../config/index.js';
import { createDeltaBroker } from '../broker/factory.js';

/** npm run test:stop-order -- XAUT  uses XAUTUSD (BTC when no asset is given). */
const config = configFromArgs();

async function main() {
  if (config.DELTA_ENV !== 'testnet' || config.MODE !== 'live') {
    throw new Error('Refusing: set DELTA_ENV=testnet and MODE=live with TESTNET API keys (this places real testnet orders).');
  }
  const broker = createDeltaBroker(config);
  const symbol = config.ST_FUTURE_SYMBOL;
  const product = await broker.getProduct(symbol);
  const t = await broker.getTicker(symbol);
  const step = (label: string, v: unknown) => console.log(`${label.padEnd(28)} ${JSON.stringify(v)}`);
  step('ticker', t);

  const open = await broker.placeOrder({ symbol, productId: product.id, side: 'BUY', size: 1, orderType: 'market' });
  step('1. open 1 long', open);
  const tick = product.tickSize;
  const stopAt = (pct: number) => Math.floor((t.mark * (1 - pct)) / tick) * tick;
  try {
    const stop = await broker.placeStopOrder({
      symbol,
      productId: product.id,
      side: 'SELL',
      size: 1,
      stopPrice: stopAt(0.05),
      trigger: config.ST_EXCHANGE_STOP_TRIGGER,
      clientOrderId: `st-test-${Date.now()}`,
    });
    step('2. stop placed (5% below)', stop);
    step('3. read back', await broker.getOrder(stop.orderId));
    step('4. edited to 6% below', await broker.editStopOrder(product.id, stop.orderId, 1, stopAt(0.06)));
    await broker.cancelOrder(product.id, stop.orderId);
    step('5. after cancel', await broker.getOrder(stop.orderId));
  } finally {
    const close = await broker.placeOrder({
      symbol,
      productId: product.id,
      side: 'SELL',
      size: 1,
      orderType: 'market',
      reduceOnly: true,
    });
    step('6. closed the contract', close);
  }
  console.log('\nExpected: step 2/3 state "pending", step 5 state "cancelled". Anything else → tell me the output.');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
