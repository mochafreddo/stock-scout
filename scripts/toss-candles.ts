import { type TossClient, TossError } from './toss-client.ts';
import { validDate } from './toss-sessions.ts';
import { confirmUsMarket, usMarkets } from './toss-stock.ts';
import {
  compareNonnegativeDecimals,
  items,
  laterThan,
  nonnegativeDecimal,
  record,
  symbolPattern,
  validTime,
} from './toss-values.ts';

const newYorkOffset = new Intl.DateTimeFormat('en', {
  timeZone: 'America/New_York',
  timeZoneName: 'longOffset',
});
const newYorkTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const tradeDateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function tradeDateMidnight(date: string) {
  const utc = Date.parse(`${date}T00:00:00Z`);
  let midnight = utc;
  for (let correction = 0; correction < 2; correction++) {
    const offset = Object.fromEntries(
      newYorkOffset.formatToParts(midnight).map(({ type, value }) => [type, value]),
    ).timeZoneName;
    const [hours, minutes, seconds = 0] = offset.slice(4).split(':').map(Number);
    midnight = utc - (offset[3] === '-' ? -1 : 1) * (hours * 3600 + minutes * 60 + seconds) * 1000;
  }
  return new Date(midnight).toISOString();
}

export function candleQuery(symbol: string | undefined, args: string[]) {
  const [interval] = args;
  if (!symbol || !symbolPattern.test(symbol) || !['1d', '1m'].includes(interval))
    throw new TossError('INPUT_INVALID');
  const query = new URLSearchParams({ symbol, interval, count: '100', adjusted: 'true' });
  const seen = new Set<string>();
  for (const arg of args.slice(1)) {
    const [key, value, ...extra] = arg.split('=');
    if (
      extra.length ||
      seen.has(key) ||
      !(
        (key === 'count' && /^(?:[1-9]\d?|1\d\d|200)$/.test(value)) ||
        (key === 'adjusted' && ['true', 'false'].includes(value)) ||
        (key === 'before' && validTime(value)) ||
        (key === 'date' && interval === '1d' && validDate(value))
      )
    )
      throw new TossError('INPUT_INVALID');
    seen.add(key);
    query.set(key, value);
  }
  const date = query.get('date');
  if (date !== null) {
    if (query.has('before')) throw new TossError('INPUT_INVALID');
    query.delete('date');
    query.set('before', tradeDateMidnight(date));
  }
  const daily = interval === '1d';
  return {
    symbol,
    query,
    date,
    source: {
      ...Object.fromEntries(query),
      ...(date === null ? {} : { date, dateTimeZone: 'America/New_York' }),
      count: Number(query.get('count')),
      adjusted: query.get('adjusted') === 'true',
      originalPricesGuaranteed: false,
      priceUnit: 'currency_per_security',
      volumeUnit: 'securities',
      timestampMeaning: daily ? 'trade_date_local_midnight' : 'minute_end_exclusive',
      usSessionSemantics: {
        ohlc: daily ? 'regular' : 'provider_trades_session_unknown',
        volume: daily ? 'consolidated_including_extended_hours' : 'selected_US_exchanges',
      },
    },
  };
}

function matchesCandlePage(
  response: {
    page?: unknown;
    omissions?: Record<string, unknown>[];
    status?: unknown;
  },
  before: string | null,
) {
  const { page, omissions = [], status } = response;
  if (!record(page)) return false;
  const hasNext = omissions.some(({ reason }) => reason === 'next_page');
  const unknown = omissions.some(({ reason }) => reason === 'pagination_unknown');
  const { nextBefore } = page;
  if (nextBefore === null) return !hasNext && !unknown;
  if (status !== 'partial') return false;
  if (nextBefore === undefined) return unknown && !hasNext;
  return (
    validTime(nextBefore) &&
    (before === null || !laterThan(nextBefore, before)) &&
    hasNext &&
    !unknown
  );
}

export function matchesCandleQuery(
  response: Parameters<typeof matchesCandlePage>[0] & { source: Record<string, unknown> },
  request: ReturnType<typeof candleQuery>,
) {
  const { source, status } = response;
  const expected: Record<string, unknown> = request.source;
  return (
    source.endpoint === '/api/v1/candles' &&
    ['symbol', 'interval', 'count', 'adjusted', 'date', 'dateTimeZone', 'before'].every(
      (key) => source[key] === expected[key],
    ) &&
    (status === 'error' ||
      ((request.date === null ||
        (typeof source.market === 'string' && usMarkets.has(source.market))) &&
        matchesCandlePage(response, request.query.get('before'))))
  );
}

export function candleBatchQuery(symbols: string | undefined, args: string[]) {
  const requested = symbols?.split(',') ?? [];
  if (
    !requested.length ||
    requested.length > 20 ||
    new Set(requested.map((symbol) => symbol.toUpperCase())).size !== requested.length
  )
    throw new TossError('INPUT_INVALID');
  return requested.map((symbol) => candleQuery(symbol, ['1d', ...args]));
}

export async function queryCandleBatch(
  client: TossClient,
  requests: ReturnType<typeof candleBatchQuery>,
  source: Record<string, unknown>,
  errorDetail: (error: unknown) => { code: string },
  reportDiagnostic: (code: string) => void,
) {
  const data: Record<string, unknown>[] = [];
  let stopped: string | undefined;
  for (const request of requests) {
    const rowSource = { ...source, ...request.source };
    if (!stopped) {
      try {
        client.checkAvailable();
      } catch (error) {
        stopped = errorDetail(error).code;
        if (!data.length) reportDiagnostic(stopped);
      }
    }
    if (stopped) {
      data.push({
        symbol: request.symbol,
        status: 'not_queried',
        summary: {
          returnedCount: null,
          latestTimestamp: null,
          latestTradeDate: null,
          tradeDateUnavailableReason: null,
        },
        data: [],
        source: rowSource,
        retrievedAt: new Date().toISOString(),
        reason: stopped,
      });
      continue;
    }
    try {
      const result = await queryCandlePage(client, request);
      const latestTimestamp = result.data[0]?.timestamp ?? null;
      const tradeDateKnown = result.source.market !== undefined;
      data.push({
        symbol: request.symbol,
        status: result.omissions.length ? 'partial' : 'success',
        summary: {
          returnedCount: result.data.length,
          latestTimestamp,
          latestTradeDate:
            latestTimestamp !== null && tradeDateKnown
              ? tradeDateFormat.format(new Date(latestTimestamp))
              : null,
          tradeDateUnavailableReason:
            latestTimestamp !== null && !tradeDateKnown ? 'market_timezone_unconfirmed' : null,
        },
        ...result,
        source: { ...source, ...result.source },
        retrievedAt: new Date().toISOString(),
      });
    } catch (error) {
      const detail = errorDetail(error);
      data.push({
        symbol: request.symbol,
        status: 'error',
        summary: {
          returnedCount: null,
          latestTimestamp: null,
          latestTradeDate: null,
          tradeDateUnavailableReason: null,
        },
        data: [],
        source: rowSource,
        retrievedAt: new Date().toISOString(),
        error: detail,
      });
      reportDiagnostic(detail.code);
    }
  }
  const usable = data.some((row) => row.status === 'success' || row.status === 'partial');
  return {
    data,
    omissions: [],
    status: data.every((row) => row.status === 'success')
      ? 'success'
      : usable
        ? 'partial'
        : 'error',
  };
}

export async function queryCandlePage(client: TossClient, request: ReturnType<typeof candleQuery>) {
  let market: string | undefined;
  if (request.date !== null) market = await confirmUsMarket(client, request.symbol);
  const value = await client.get(`/api/v1/candles?${request.query}`);
  return {
    ...candleResult(value, request),
    source: { ...request.source, ...(market === undefined ? {} : { market }) },
  };
}

function isNewYorkMidnight(timestamp: string) {
  return newYorkTime.format(new Date(timestamp)) === '00:00:00' && !/\.\d*[1-9]/.test(timestamp);
}

export function candleResult(value: unknown, { query, date }: ReturnType<typeof candleQuery>) {
  const count = Number(query.get('count'));
  if (!record(value) || !Array.isArray(value.candles) || value.candles.length > count)
    throw new TossError('RESPONSE_INVALID');
  const result = items(value.candles, (row) => {
    if (
      !record(row) ||
      !validTime(row.timestamp) ||
      (date !== null && !isNewYorkMidnight(row.timestamp)) ||
      !nonnegativeDecimal(row.openPrice) ||
      !nonnegativeDecimal(row.highPrice) ||
      !nonnegativeDecimal(row.lowPrice) ||
      !nonnegativeDecimal(row.closePrice) ||
      !nonnegativeDecimal(row.volume) ||
      compareNonnegativeDecimals(row.openPrice, row.lowPrice) < 0 ||
      compareNonnegativeDecimals(row.openPrice, row.highPrice) > 0 ||
      compareNonnegativeDecimals(row.closePrice, row.lowPrice) < 0 ||
      compareNonnegativeDecimals(row.closePrice, row.highPrice) > 0 ||
      typeof row.currency !== 'string' ||
      !row.currency.trim()
    )
      return;
    return {
      timestamp: row.timestamp,
      openPrice: row.openPrice,
      highPrice: row.highPrice,
      lowPrice: row.lowPrice,
      closePrice: row.closePrice,
      volume: row.volume,
      currency: row.currency,
      completion: 'unknown',
      inProgress: 'unknown',
    };
  });
  const before = query.get('before');
  if (
    result.data.some(
      (row, index) =>
        (before !== null && laterThan(row.timestamp, before)) ||
        (index > 0 && laterThan(row.timestamp, result.data[index - 1].timestamp)),
    )
  )
    throw new TossError('RESPONSE_INVALID');
  if (
    value.nextBefore !== null &&
    value.nextBefore !== undefined &&
    (!validTime(value.nextBefore) || (before !== null && laterThan(value.nextBefore, before)))
  )
    throw new TossError('RESPONSE_INVALID');
  if (value.nextBefore === undefined) result.omissions.push({ reason: 'pagination_unknown' });
  else if (value.nextBefore !== null) result.omissions.push({ reason: 'next_page' });
  return {
    ...result,
    page: { nextBefore: value.nextBefore },
  };
}
