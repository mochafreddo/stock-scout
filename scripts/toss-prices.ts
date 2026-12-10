import { isDeepStrictEqual } from 'node:util';
import { TossError } from './toss-client.ts';
import {
  currencyPattern,
  items,
  laterThan,
  nonnegativeDecimal,
  record,
  symbolPattern,
  validTime,
  wholeSecondMillis,
} from './toss-values.ts';

type Price = { symbol: string; lastPrice: string; currency: string; timestamp?: string | null };

export function priceQuery(rawSymbols: string | undefined, args: string[]) {
  if (!rawSymbols) throw new TossError('INPUT_INVALID');
  const symbols = rawSymbols.split(',');
  if (symbols.length > 200 || !symbols.every((symbol) => symbolPattern.test(symbol)))
    throw new TossError('INPUT_INVALID');
  let staleAfterSeconds = 900;
  if (args.length) {
    const match = /^staleAfterSeconds=(0|[1-9]\d*)$/.exec(args[0]);
    if (args.length !== 1 || !match) throw new TossError('INPUT_INVALID');
    staleAfterSeconds = Number(match[1]);
    if (!Number.isSafeInteger(staleAfterSeconds)) throw new TossError('INPUT_INVALID');
  }
  return { query: new URLSearchParams({ symbols: rawSymbols }), symbols, staleAfterSeconds };
}

export function matchesPriceQuery(
  response: {
    source: Record<string, unknown>;
    data: Record<string, unknown>[];
    status?: unknown;
    omissions?: Record<string, unknown>[];
    retrievedAt: string;
  },
  request: ReturnType<typeof priceQuery>,
) {
  const { source, data, status, omissions = [], retrievedAt } = response;
  if (source.endpoint !== '/api/v1/prices') return false;
  if (!data.length) return status !== 'partial';
  const remaining = new Set(request.symbols);
  for (const { symbol, lastPrice, currency, timestamp, priceAge: reportedAge } of data) {
    if (
      typeof symbol !== 'string' ||
      !remaining.delete(symbol) ||
      !nonnegativeDecimal(lastPrice) ||
      typeof currency !== 'string' ||
      !currencyPattern.test(currency) ||
      (timestamp !== undefined && timestamp !== null && !validTime(timestamp))
    )
      return false;
    if (
      !isDeepStrictEqual(reportedAge, priceAge(timestamp, request.staleAfterSeconds, retrievedAt))
    )
      return false;
  }
  for (const { reason, symbol } of omissions) {
    if (reason === 'missing_item' && (typeof symbol !== 'string' || !remaining.delete(symbol)))
      return false;
  }
  return remaining.size === 0;
}

export function priceResult(value: unknown, { symbols }: ReturnType<typeof priceQuery>) {
  if (!Array.isArray(value)) throw new TossError('RESPONSE_INVALID');
  const rows: unknown[] = value;
  const counts = new Map(symbols.map((symbol) => [symbol, 0]));
  for (const row of rows) {
    if (!record(row) || typeof row.symbol !== 'string') continue;
    const count = counts.get(row.symbol);
    if (count !== undefined) counts.set(row.symbol, count + 1);
  }
  const { data, omissions } = items<Price>(rows, (row) => {
    if (!record(row)) return;
    const { symbol, lastPrice, currency, timestamp } = row;
    if (
      typeof symbol !== 'string' ||
      counts.get(symbol) !== 1 ||
      !nonnegativeDecimal(lastPrice) ||
      typeof currency !== 'string' ||
      !currencyPattern.test(currency) ||
      (timestamp !== undefined && timestamp !== null && !validTime(timestamp))
    )
      return;
    counts.delete(symbol);
    return {
      symbol,
      lastPrice,
      currency,
      ...('timestamp' in row ? { timestamp } : {}),
    };
  });
  const missing = rows.length
    ? Array.from(counts.keys(), (symbol) => ({ symbol, reason: 'missing_item' }))
    : [];
  return { data, omissions: [...omissions, ...missing] };
}
export function priceAge(
  timestamp: Price['timestamp'],
  thresholdSeconds: number,
  retrievedAt: string,
) {
  if (timestamp === undefined || timestamp === null || laterThan(timestamp, retrievedAt))
    return {
      seconds: null,
      thresholdSeconds,
      exceedsThreshold: null,
      unavailableReason:
        timestamp === undefined
          ? 'timestamp_missing'
          : timestamp === null
            ? 'timestamp_null'
            : 'timestamp_future',
    };
  const fraction = (value: string) => Number(`0.${/\.(\d+)/.exec(value)?.[1] ?? '0'}`);
  const seconds =
    (wholeSecondMillis(retrievedAt) - wholeSecondMillis(timestamp)) / 1000 +
    fraction(retrievedAt) -
    fraction(timestamp);
  return {
    seconds,
    thresholdSeconds,
    exceedsThreshold: laterThan(retrievedAt, timestamp, thresholdSeconds),
  };
}

export function priceClassification(exceedsThreshold: boolean | null) {
  if (exceedsThreshold === null) return 'timestamp_unknown';
  return exceedsThreshold ? 'reference_price' : 'within_threshold';
}
