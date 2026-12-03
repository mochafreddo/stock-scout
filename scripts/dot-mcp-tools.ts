import { isDeepStrictEqual } from 'node:util';
import { candleQuery } from './toss-candles.ts';
import { discoveryQuery, rankingDurations, rankingTypes } from './toss-discovery.ts';
import { priceAge, priceQuery } from './toss-prices.ts';
import { validDate } from './toss-sessions.ts';
import { isinPattern, listingKey, marketPattern, usMarkets } from './toss-stock.ts';
import {
  currencyPattern,
  laterThan,
  nonnegativeDecimal,
  record,
  symbolPattern,
  validTime,
} from './toss-values.ts';

const symbol = { type: 'string', pattern: symbolPattern.source, not: { pattern: '^-' } };
const date = { type: 'string', format: 'date' };
const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });

function tool(
  name: string,
  description: string,
  properties: Record<string, object>,
  required: string[],
  constraints: object = {},
) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
      ...constraints,
    },
    annotations: { readOnlyHint: true },
  };
}

export const marketTools = [
  tool(
    'prices',
    'Query prices by symbol only. A market or ISIN selected with stock does not carry over. For a shared symbol, leave the price unattributed unless other evidence identifies the listing. Provider timestamps can be absent or null. retrievedAt is the CLI retrieval time.',
    {
      symbols: { type: 'array', minItems: 1, maxItems: 200, items: symbol },
      staleAfterSeconds: integer(0, Number.MAX_SAFE_INTEGER),
    },
    ['symbols'],
  ),
  tool(
    'rankings',
    'Query US market rankings by type and duration.',
    {
      type: { type: 'string', enum: rankingTypes },
      duration: { type: 'string', enum: rankingDurations },
      count: integer(1, 100),
    },
    ['type', 'duration'],
    {
      not: {
        properties: {
          type: { enum: ['TOP_GAINERS', 'TOP_LOSERS'] },
          duration: { const: 'realtime' },
        },
      },
    },
  ),
  tool(
    'stock',
    'Identify a stock by symbol. Select an ambiguous listing by market and optional ISIN for this lookup only. Use "-" for a missing ISIN.',
    {
      symbol,
      market: { type: 'string', pattern: marketPattern.source },
      isin: { type: 'string', anyOf: [{ pattern: isinPattern.source }, { const: '-' }] },
    },
    ['symbol'],
    { dependentRequired: { isin: ['market'] } },
  ),
  tool(
    'candles',
    'Query one daily candle page by symbol. No page inherits the market or ISIN selected with stock. With date, the CLI independently confirms a US listing market and rejects ambiguous symbols. For a shared symbol, leave candles unattributed unless other evidence identifies the listing. Track every boundary requested for this query, including source.before from the initial date lookup. Compare page.nextBefore with all of them as instants using their UTC offsets and full fractional seconds. On a match, stop and report the coverage obtained and what remains unconfirmed. If another page is needed and the boundary is new, pass page.nextBefore unchanged as before, omit date, and keep the same symbol, interval, count and adjustment.',
    {
      symbol,
      interval: { type: 'string', const: '1d' },
      count: integer(1, 200),
      adjusted: { type: 'boolean' },
      before: { type: 'string', format: 'date-time' },
      date,
    },
    ['symbol'],
    { not: { required: ['before', 'date'] } },
  ),
  tool(
    'sessions',
    'Query the US market calendar for a date. today.regularMarket.startTime gives the regular opening time when available.',
    { date },
    ['date'],
  ),
];

function validSymbol(value: unknown): value is string {
  return typeof value === 'string' && !value.startsWith('-') && symbolPattern.test(value);
}
function inRange(value: unknown, min: number, max: number) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function marketArgs(params: unknown): string[] | undefined {
  if (!record(params) || !record(params.arguments)) return;
  const args = params.arguments;
  const definition = marketTools.find(({ name }) => name === params.name);
  if (
    !definition ||
    Object.keys(args).some((key) => !Object.hasOwn(definition.inputSchema.properties, key))
  )
    return;
  switch (params.name) {
    case 'prices': {
      const { symbols, staleAfterSeconds } = args;
      if (
        !Array.isArray(symbols) ||
        !symbols.length ||
        symbols.length > 200 ||
        !symbols.every(validSymbol) ||
        (staleAfterSeconds !== undefined && !inRange(staleAfterSeconds, 0, Number.MAX_SAFE_INTEGER))
      )
        return;
      return [
        'prices',
        symbols.join(','),
        ...(staleAfterSeconds === undefined ? [] : [`staleAfterSeconds=${staleAfterSeconds}`]),
      ];
    }
    case 'rankings': {
      const { type, duration, count } = args;
      if (
        typeof type !== 'string' ||
        !rankingTypes.includes(type) ||
        typeof duration !== 'string' ||
        !rankingDurations.includes(duration) ||
        (type.startsWith('TOP_') && duration === 'realtime') ||
        (count !== undefined && !inRange(count, 1, 100))
      )
        return;
      return ['rankings', type, duration, ...(count === undefined ? [] : [String(count)])];
    }
    case 'stock': {
      const { symbol, market, isin } = args;
      if (
        !validSymbol(symbol) ||
        (market !== undefined && (typeof market !== 'string' || !marketPattern.test(market))) ||
        (isin !== undefined &&
          (market === undefined ||
            typeof isin !== 'string' ||
            (isin !== '-' && !isinPattern.test(isin))))
      )
        return;
      return [
        'stock',
        symbol,
        ...(market === undefined ? [] : [market]),
        ...(isin === undefined ? [] : [isin]),
      ];
    }
    case 'candles': {
      const { symbol, interval, count, adjusted, before, date } = args;
      if (
        !validSymbol(symbol) ||
        (interval !== undefined && interval !== '1d') ||
        (count !== undefined && !inRange(count, 1, 200)) ||
        (adjusted !== undefined && typeof adjusted !== 'boolean') ||
        (before !== undefined && !validTime(before)) ||
        (date !== undefined && (!validDate(date) || before !== undefined))
      )
        return;
      return [
        'candles',
        symbol,
        '1d',
        ...Object.entries({ count, adjusted, before, date })
          .filter(([, v]) => v !== undefined)
          .map(([key, value]) => `${key}=${value}`),
      ];
    }
    case 'sessions':
      if (validDate(args.date)) return ['sessions', args.date];
  }
}

export type CliResponse = Record<string, unknown> & {
  data: Record<string, unknown>[];
  omissions?: Record<string, unknown>[];
  retrievedAt: string;
  source: Record<string, unknown>;
};

function matchesListing(row: Record<string, unknown>, [command, symbol, market, isin]: string[]) {
  return (
    row.symbol === symbol &&
    (command !== 'stock' ||
      ((market === undefined || row.market === market) &&
        (isin === undefined || row.isinCode === (isin === '-' ? null : isin))))
  );
}

export function matchesListingChoices(choices: unknown, args: string[]) {
  if (
    (args[0] !== 'stock' &&
      !(args[0] === 'candles' && candleQuery(args[1], args.slice(2)).date !== null)) ||
    !Array.isArray(choices) ||
    choices.length < 2
  )
    return false;

  const listings = new Set<string>();
  for (const choice of choices) {
    if (
      !record(choice) ||
      !matchesListing(choice, args) ||
      Object.keys(choice).length !== 4 ||
      typeof choice.symbol !== 'string' ||
      !symbolPattern.test(choice.symbol) ||
      typeof choice.market !== 'string' ||
      !marketPattern.test(choice.market) ||
      !(
        choice.name === null ||
        (typeof choice.name === 'string' && choice.name.trim().length > 0)
      ) ||
      !(
        choice.isinCode === null ||
        (typeof choice.isinCode === 'string' && isinPattern.test(choice.isinCode))
      )
    )
      return false;
    const listing = listingKey(choice.market, choice.isinCode);
    if (listings.has(listing)) return false;
    listings.add(listing);
  }
  return true;
}

function matchesCandlePage(response: CliResponse, before: string | null) {
  const { page, omissions = [], status } = response;
  if (!record(page)) return false;
  const hasNext = omissions.some(({ reason }) => reason === 'next_page');
  const unknown = omissions.some(({ reason }) => reason === 'pagination_unknown');
  const { nextBefore } = page;
  if (nextBefore === null) return !hasNext && !unknown;
  if (status !== 'partial') return false;
  if (nextBefore === undefined) return unknown && !hasNext;
  return (
    typeof nextBefore === 'string' &&
    validTime(nextBefore) &&
    (before === null || !laterThan(nextBefore, before)) &&
    hasNext &&
    !unknown
  );
}

export function matchesMarketQuery(response: CliResponse, args: string[]) {
  const { source, data, status, omissions = [] } = response;
  const [command, target] = args;
  if (status === 'error') {
    if (data.length) return false;
    if (Object.keys(source).length === 1) return true;
  }
  switch (command) {
    case 'prices': {
      if (source.endpoint !== '/api/v1/prices') return false;
      if (!data.length) return status !== 'partial';
      const request = priceQuery(target, args.slice(2));
      const remaining = new Set(request.symbols.split(','));
      for (const { symbol, lastPrice, currency, timestamp, priceAge: reportedAge } of data) {
        if (
          typeof symbol !== 'string' ||
          !remaining.delete(symbol) ||
          !nonnegativeDecimal(lastPrice) ||
          typeof currency !== 'string' ||
          !currencyPattern.test(currency) ||
          (timestamp !== undefined &&
            timestamp !== null &&
            (typeof timestamp !== 'string' || !validTime(timestamp)))
        )
          return false;
        const [expected] = priceAge(
          [{ symbol, lastPrice, currency, timestamp }],
          request,
          response.retrievedAt,
        );
        if (!isDeepStrictEqual(reportedAge, expected.priceAge)) return false;
      }
      for (const { reason, symbol } of omissions) {
        if (reason === 'missing_item' && (typeof symbol !== 'string' || !remaining.delete(symbol)))
          return false;
      }
      return remaining.size === 0;
    }
    case 'stock':
      return (
        source.endpoint === '/api/v1/stocks' &&
        (status === 'error' || (data.length === 1 && matchesListing(data[0], args)))
      );
    case 'rankings': {
      const expected = discoveryQuery(command, target, args.slice(2)).source;
      return (
        source.endpoint === '/api/v1/rankings' &&
        Object.entries(expected).every(([key, value]) => source[key] === value)
      );
    }
    case 'candles': {
      const request = candleQuery(target, args.slice(2));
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
    case 'sessions':
      return (
        source.endpoint === '/api/v1/market-calendar/US' &&
        source.date === target &&
        !Object.hasOwn(source, 'symbol') &&
        (status === 'error' ||
          (data.length === 1 && record(data[0].today) && data[0].today.date === target))
      );
    default:
      return false;
  }
}
