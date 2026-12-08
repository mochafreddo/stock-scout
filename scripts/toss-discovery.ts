import { TossError } from './toss-client.ts';
import { isinPattern, securityTypes, usMarkets } from './toss-stock.ts';
import {
  compareNonnegativeDecimals,
  currencyPattern,
  decimal,
  items,
  nonnegativeDecimal,
  record,
  symbolPattern,
  validTime,
} from './toss-values.ts';

export const rankingsEndpoint = '/api/v1/rankings';
export const rankingTypes = [
  'MARKET_TRADING_AMOUNT',
  'MARKET_TRADING_VOLUME',
  'TOP_GAINERS',
  'TOP_LOSERS',
];
export const rankingDurations = ['realtime', '1d', '1w', '1mo', '3mo', '6mo', '1y'];

export function discoveryQuery(
  command: 'rankings' | 'tradable',
  target: string | undefined,
  args: string[],
) {
  if (command === 'rankings') {
    const query = rankingQuery(target, args);
    const count = Number(query.get('count'));
    return {
      query,
      source: { ...Object.fromEntries(query), aggregation: 'US_market' },
      parse: (value: unknown) => rankingResult(value, count),
    };
  }
  const query = tradableQuery(target, args);
  return {
    query,
    source: Object.fromEntries(query),
    parse: (value: unknown) => tradableResult(value, query),
  };
}

export function matchesRankingSource(
  source: Record<string, unknown>,
  type: string,
  args: string[],
) {
  const expected = discoveryQuery('rankings', type, args).source;
  return (
    source.endpoint === rankingsEndpoint &&
    Object.entries(expected).every(([key, value]) => source[key] === value)
  );
}

function rankingQuery(type: string | undefined, args: string[]) {
  const [duration, count = '20'] = args;
  if (
    !type ||
    !rankingTypes.includes(type) ||
    !rankingDurations.includes(duration) ||
    (type.startsWith('TOP_') && duration === 'realtime') ||
    !/^(?:[1-9]\d?|100)$/.test(count) ||
    args.length > 2
  )
    throw new TossError('INPUT_INVALID');
  return new URLSearchParams({ type, duration, count, marketCountry: 'US' });
}
function rankingItem(row: unknown) {
  if (
    !record(row) ||
    typeof row.rank !== 'number' ||
    !Number.isInteger(row.rank) ||
    row.rank < 1 ||
    row.rank > 100 ||
    typeof row.symbol !== 'string' ||
    !symbolPattern.test(row.symbol) ||
    typeof row.currency !== 'string' ||
    !currencyPattern.test(row.currency) ||
    !nonnegativeDecimal(row.tradingVolume) ||
    !nonnegativeDecimal(row.tradingAmount) ||
    !record(row.price)
  )
    return;
  const { lastPrice, basePrice, changeRate } = row.price;
  if (
    !nonnegativeDecimal(lastPrice) ||
    !nonnegativeDecimal(basePrice) ||
    (changeRate != null && (!decimal(changeRate) || !/[1-9]/.test(basePrice)))
  )
    return;
  if (changeRate != null && /[1-9]/.test(changeRate)) {
    const priceDirection = compareNonnegativeDecimals(lastPrice, basePrice);
    const rateDirection = changeRate.startsWith('-') ? -1 : 1;
    if (priceDirection === -rateDirection) return;
  }
  return {
    rank: row.rank,
    symbol: row.symbol,
    currency: row.currency,
    price: { lastPrice, basePrice, changeRate },
    tradingVolume: row.tradingVolume,
    tradingAmount: row.tradingAmount,
  };
}
function rankingResult(value: unknown, count: number) {
  if (!record(value) || !Array.isArray(value.rankings) || value.rankings.length > count)
    throw new TossError('RESPONSE_INVALID');
  const { rankedAt, rankings } = value;
  if (rankedAt !== undefined && (rankings.length ? !validTime(rankedAt) : rankedAt !== null))
    throw new TossError('RESPONSE_INVALID');
  const result = items(rankings, rankingItem);
  if (result.data.some((row, index) => index > 0 && row.rank < result.data[index - 1].rank))
    throw new TossError('RESPONSE_INVALID');
  if (rankings.length && rankings.length < count)
    result.omissions.push({ reason: 'fewer_than_requested' });
  if (rankings.length && rankedAt === undefined)
    result.omissions.push({ reason: 'ranked_at_missing' });
  return { ...result, source: { rankedAt } };
}

function tradableQuery(market: string | undefined, args: string[]) {
  if (!market || !usMarkets.has(market)) throw new TossError('INPUT_INVALID');
  const query = new URLSearchParams({ market });
  for (const arg of args) {
    const [key, value, ...extra] = arg.split('=');
    if (
      extra.length ||
      query.has(key) ||
      !(
        (key === 'status' && ['ACTIVE', 'DELISTED', 'SCHEDULED'].includes(value)) ||
        (key === 'securityType' && securityTypes.has(value)) ||
        (key === 'commonShare' && ['true', 'false'].includes(value))
      )
    )
      throw new TossError('INPUT_INVALID');
    query.set(key, value);
  }
  if (!query.has('status')) query.set('status', 'ACTIVE');
  return query;
}
function tradableResult(value: unknown, query: URLSearchParams) {
  if (!Array.isArray(value)) throw new TossError('RESPONSE_INVALID');
  const requestedType = query.get('securityType');
  const requestedCommonShare = query.get('commonShare');
  return items(value, (row) => {
    if (!record(row)) return;
    const { symbol, name, securityType, isCommonShare, isinCode } = row;
    if (
      typeof symbol !== 'string' ||
      !symbolPattern.test(symbol) ||
      typeof name !== 'string' ||
      !name.trim() ||
      typeof securityType !== 'string' ||
      !/^[A-Z][A-Z0-9_]*$/.test(securityType) ||
      typeof isCommonShare !== 'boolean' ||
      typeof isinCode !== 'string' ||
      (isinCode !== '' && !isinPattern.test(isinCode)) ||
      (requestedType !== null && securityType !== requestedType) ||
      (requestedCommonShare !== null && String(isCommonShare) !== requestedCommonShare)
    )
      return;
    return { symbol, name, securityType, isCommonShare, isinCode };
  });
}
