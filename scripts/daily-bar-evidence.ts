import { candleQuery, candleResult, matchesCandleQuery } from './toss-candles.ts';
import { usDate } from './toss-sessions.ts';
import { compareNonnegativeDecimals, laterThan, record, validTime } from './toss-values.ts';

export function adjustedBarOptions(through: string) {
  return ['count=100', 'adjusted=true', `date=${through}`];
}

type Row = Record<string, unknown>;
type Bar = ReturnType<typeof candleResult>['data'][number];
type Observation = {
  date: string;
  completion: 'unknown' | 'complete' | 'incomplete';
  inProgress: 'unknown' | boolean;
};
type Disposition =
  | 'MARKET_CLOSED'
  | 'REGULAR_CLOSE_UNCONFIRMED'
  | 'UNCLOSED_AT_RETRIEVAL'
  | 'CONFLICTING_BAR';

const decimalFields = ['openPrice', 'highPrice', 'lowPrice', 'closePrice', 'volume'] as const;

export function dailyBarEvidence(
  listing: { symbol: string; market: string; isinCode: string | null },
  batch: { source: Row; data: Row[]; retrievedAt: string | null; error: string | null },
  through: string,
  dates: string[],
  sessions: ReadonlyMap<string, { endTime: string } | null | undefined>,
  unavailable: string,
) {
  const symbolKey = listing.symbol.toUpperCase();
  const rows = batch.data.filter(
    ({ symbol }) => typeof symbol === 'string' && symbol.toUpperCase() === symbolKey,
  );
  const item = rows.length === 1 ? rows[0] : undefined;
  const status = item?.status;
  const queryStatus =
    status === 'success' || status === 'partial' || status === 'error' || status === 'not_queried'
      ? status
      : 'unavailable';
  const omissions = Array.isArray(item?.omissions) ? item.omissions.filter(record) : [];
  const providerFinality: Observation[] = [];
  const excluded = new Map<string, Disposition>();
  const bars = new Map<string, Bar>();
  const base = { status: queryStatus, omissions, providerFinality, excluded, bars };
  function unavailableEvidence(reason: string) {
    return { ...base, reason, retrievedAt: null, olderPages: 'unknown' as const };
  }

  if (rows.length > 1 || (item && item.symbol !== listing.symbol))
    return unavailableEvidence('CANDLE_SOURCE_UNCONFIRMED');
  if (!item || (status !== 'success' && status !== 'partial')) {
    const code =
      status === 'not_queried' ? item?.reason : record(item?.error) ? item.error.code : null;
    return unavailableEvidence(
      typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)
        ? code
        : (batch.error ?? unavailable),
    );
  }
  const { source, retrievedAt, data, page } = item;
  const request = candleQuery(listing.symbol, ['1d', ...adjustedBarOptions(through)]);
  if (
    batch.source.provider !== 'tossinvest' ||
    batch.source.endpoint !== '/api/v1/candles' ||
    !record(source) ||
    source.provider !== 'tossinvest' ||
    source.market !== listing.market ||
    (source.isinCode !== undefined && source.isinCode !== listing.isinCode) ||
    !validTime(retrievedAt) ||
    batch.retrievedAt === null ||
    laterThan(retrievedAt, batch.retrievedAt) ||
    !Array.isArray(data) ||
    !Array.isArray(item.omissions) ||
    omissions.length !== item.omissions.length ||
    omissions.some(
      ({ reason, index }) =>
        reason !== 'next_page' &&
        reason !== 'pagination_unknown' &&
        !(
          reason === 'invalid_item' &&
          typeof index === 'number' &&
          Number.isInteger(index) &&
          index >= 0 &&
          index < request.source.count
        ),
    ) ||
    (status === 'success') !== (omissions.length === 0) ||
    !record(page) ||
    !matchesCandleQuery({ source, status, omissions, page }, request)
  )
    return unavailableEvidence('CANDLE_SOURCE_UNCONFIRMED');

  let parsed: ReturnType<typeof candleResult>;
  try {
    parsed = candleResult({ candles: data, nextBefore: page.nextBefore }, request);
  } catch {
    return unavailableEvidence('INVALID_BAR');
  }
  const discarded = new Set(
    parsed.omissions.filter(({ reason }) => reason === 'invalid_item').map(({ index }) => index),
  );
  const required = new Set(dates);
  let parsedIndex = 0;
  for (const [index, row] of data.entries()) {
    if (discarded.has(index) || !record(row)) continue;
    const bar = parsed.data[parsedIndex++];
    const date = usDate.format(new Date(bar.timestamp));
    if (date < dates[0] && !sessions.has(date)) continue;
    const { completion, inProgress } = row;
    providerFinality.push({
      date,
      completion: completion === 'complete' || completion === 'incomplete' ? completion : 'unknown',
      inProgress: typeof inProgress === 'boolean' ? inProgress : 'unknown',
    });
    const session = sessions.get(date);
    if (session === null) excluded.set(date, 'MARKET_CLOSED');
    else if (!session) excluded.set(date, 'REGULAR_CLOSE_UNCONFIRMED');
    else if (laterThan(session.endTime, retrievedAt)) excluded.set(date, 'UNCLOSED_AT_RETRIEVAL');
    if (!required.has(date) || excluded.has(date)) continue;
    const prior = bars.get(date);
    if (!prior) {
      bars.set(date, bar);
    } else if (
      prior.currency !== bar.currency ||
      decimalFields.some((field) => compareNonnegativeDecimals(prior[field], bar[field]) !== 0)
    ) {
      bars.delete(date);
      excluded.set(date, 'CONFLICTING_BAR');
    }
  }
  return {
    ...base,
    reason: null,
    retrievedAt,
    olderPages:
      page.nextBefore === null
        ? ('no' as const)
        : page.nextBefore === undefined
          ? ('unknown' as const)
          : ('yes' as const),
    omissions: [
      ...omissions,
      ...parsed.omissions.filter(({ reason }) => reason === 'invalid_item'),
    ],
  };
}
