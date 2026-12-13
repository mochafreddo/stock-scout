import { readFileSync } from 'node:fs';
import { runTradingForwardDay } from '../scripts/trading-forward.ts';
import { synchronizeFirstOpen } from './trading-sqlite-contention.mjs';

globalThis.fetch = () => process.exit(2);
synchronizeFirstOpen();

try {
  runTradingForwardDay(...JSON.parse(readFileSync(0, 'utf8')));
} catch (error) {
  if (error.errcode === 5 || error.message === 'Unexpected forward date') process.exit(1);
  throw error;
}
