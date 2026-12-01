import { priceAge } from '../scripts/toss-prices.ts';
import {
  currencyPattern,
  nonnegativeDecimal,
  record,
  symbolPattern,
  validTime,
} from '../scripts/toss-values.ts';
import { readJsonInput, requireInput } from './consumer-input.mjs';

const [asOf, ...extra] = process.argv.slice(2);
if (!asOf || !validTime(asOf) || extra.length)
  throw new TypeError('Usage: node examples/price-consumer.mjs REPORT_TIMESTAMP < prices.json');
const query = readJsonInput();
requireInput(
  record(query) &&
    query.version === 1 &&
    ['success', 'partial'].includes(query.status) &&
    query.source?.endpoint === '/api/v1/prices' &&
    !Object.hasOwn(query, 'error') &&
    Array.isArray(query.data) &&
    Array.isArray(query.omissions) &&
    (query.status === 'success'
      ? query.omissions.length === 0
      : query.data.length > 0 &&
        query.omissions.length > 0 &&
        query.omissions.every(
          (item) => record(item) && typeof item.reason === 'string' && item.reason.trim(),
        )),
  'Expected a usable prices CLI response',
);
const prices = query.data.map((row) => {
  requireInput(
    record(row) &&
      typeof row.symbol === 'string' &&
      symbolPattern.test(row.symbol) &&
      nonnegativeDecimal(row.lastPrice) &&
      typeof row.currency === 'string' &&
      currencyPattern.test(row.currency),
    'Expected a price row with a symbol, nonnegative decimal price and currency',
  );
  const threshold = row.priceAge?.thresholdSeconds;
  requireInput(
    Number.isSafeInteger(threshold) &&
      threshold >= 0 &&
      (row.timestamp === undefined || row.timestamp === null || validTime(row.timestamp)),
    'Expected the query threshold and a valid source timestamp',
  );
  const [price] = priceAge([row], { staleAfterSeconds: threshold }, asOf);
  return {
    ...price,
    classification:
      price.priceAge.exceedsThreshold === null
        ? 'timestamp_unknown'
        : price.priceAge.exceedsThreshold
          ? 'reference_price'
          : 'within_threshold',
  };
});
process.stdout.write(`${JSON.stringify({ query, report: { asOf, prices } })}\n`);
