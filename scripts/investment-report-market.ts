import { listingEarnings } from './candidate-earnings.ts';
import { adjustedBars, market, rankedListings, type reportCalendar } from './candidate-report.ts';
import { matchesMarketQuery } from './dot-mcp-tools.ts';
import { candleQuery, candleResult } from './toss-candles.ts';
import { isinPattern, securityTypes } from './toss-stock.ts';
import { laterThan, nonnegativeDecimal, record, validTime } from './toss-values.ts';

type Calendar = ReturnType<typeof reportCalendar>;
type Listing = ReturnType<typeof rankedListings>['eligible'][number];
type Result = ReturnType<typeof market>;
const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });

function dailyBars(
  listing: Listing,
  batch: Result | undefined,
  calendar: Calendar,
  through?: string,
) {
  const dates = calendar.weeks.flat();
  const rows = batch?.data.filter((row) => row.symbol === listing.symbol);
  const row = rows?.length === 1 ? rows[0] : undefined;
  function missing(reason: string) {
    return { bars: [], barsRetrievedAt: null, missingDates: dates, barGaps: [reason] };
  }
  if (!through || !batch) return missing('WEEKLY_SCHEDULE_UNCONFIRMED');
  if (!row || (row.status !== 'partial' && row.status !== 'success')) {
    const code =
      row?.status === 'not_queried'
        ? row.reason
        : record(row?.error)
          ? row.error.code
          : batch.error;
    return missing(
      typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : 'CANDLES_UNAVAILABLE',
    );
  }
  const { source, retrievedAt, data, omissions, page } = row;
  const args = ['candles', listing.symbol, '1d', 'count=100', 'adjusted=true', 'date=' + through];
  if (
    !record(source) ||
    batch.source.endpoint !== '/api/v1/candles' ||
    source.provider !== 'tossinvest' ||
    source.market !== listing.market ||
    (source.isinCode !== undefined && source.isinCode !== listing.isinCode) ||
    !validTime(retrievedAt) ||
    !Array.isArray(data) ||
    !data.every(record) ||
    !Array.isArray(omissions) ||
    !omissions.every(record) ||
    !record(page) ||
    !matchesMarketQuery({ source, retrievedAt, data, status: row.status, omissions, page }, args)
  )
    return missing('CANDLE_SOURCE_UNCONFIRMED');
  try {
    const parsed = candleResult(
      { candles: data, nextBefore: page.nextBefore },
      candleQuery(listing.symbol, args.slice(2)),
    );
    const bars = new Map<string, (typeof parsed.data)[number]>();
    const conflicts = new Set<string>();
    for (const bar of parsed.data) {
      const date = ny.format(new Date(bar.timestamp));
      const session = calendar.days.get(date);
      if (
        !dates.includes(date) ||
        !session ||
        laterThan(session.endTime, retrievedAt) ||
        laterThan(session.endTime, calendar.reportAt)
      )
        continue;
      if (
        bar.currency !== 'USD' ||
        (bars.has(date) && JSON.stringify(bars.get(date)) !== JSON.stringify(bar))
      )
        conflicts.add(date);
      bars.set(date, bar);
    }
    for (const date of conflicts) bars.delete(date);
    const missingDates = dates.filter((date) => !bars.has(date));
    const barGaps = new Set(
      [...omissions, ...parsed.omissions]
        .map((o) => o.reason)
        .filter((s): s is string => typeof s === 'string' && /^[a-z_]+$/.test(s)),
    );
    if (conflicts.size) barGaps.add('CONFLICTING_BAR');
    if (missingDates.length) barGaps.add('MISSING_BAR');
    return {
      bars: dates.flatMap((date) => bars.get(date) ?? []),
      barsRetrievedAt: retrievedAt,
      missingDates,
      barGaps: [...barGaps],
    };
  } catch {
    return missing('INVALID_BAR');
  }
}

export async function collectMarketEvidence(calendar: Calendar) {
  const { days, weeks, reportAt, tradeDate, nextRegularClose } = calendar;
  const identities = new Map<string, string>();
  const amounts = new Map<string, string>();
  let rankingRetrievedAt: string | null = null;
  const ranking = rankedListings(
    (...args) => {
      const result = market(...args);
      if (result.status === 'error' || !result.retrievedAt) return result;
      if (args[0] === 'rankings') {
        rankingRetrievedAt = result.retrievedAt;
        if (
          validTime(result.source.rankedAt) &&
          (laterThan(result.source.rankedAt, reportAt) ||
            laterThan(result.source.rankedAt, result.retrievedAt))
        )
          return { ...result, status: 'error', error: 'RANKING_TIME_UNCONFIRMED', data: [] };
        for (const row of result.data)
          if (
            typeof row.symbol === 'string' &&
            row.currency === 'USD' &&
            nonnegativeDecimal(row.tradingAmount)
          )
            amounts.set(row.symbol, row.tradingAmount);
      } else {
        const stock = result.data[0];
        if (
          !matchesMarketQuery({ ...result, retrievedAt: result.retrievedAt }, args) ||
          (result.source.symbol !== undefined && result.source.symbol !== stock.symbol) ||
          (result.source.market !== undefined && result.source.market !== stock.market) ||
          (result.source.isinCode !== undefined && result.source.isinCode !== stock.isinCode) ||
          (stock.isinCode !== null &&
            !(typeof stock.isinCode === 'string' && isinPattern.test(stock.isinCode)))
        )
          return { ...result, status: 'error', error: 'IDENTITY_UNCONFIRMED', data: [] };
        identities.set(args[1], result.retrievedAt);
      }
      return result;
    },
    (type) => securityTypes.has(type),
  );
  const through = calendar.status === 'open' ? weeks.at(-1)?.at(-1) : undefined;
  const listings = ranking.eligible;
  const batch = listings.length && through ? adjustedBars(listings, through) : undefined;
  const priceArgs = ['prices', listings.map((l) => l.symbol).join(',')];
  const prices = listings.length ? market(...priceArgs) : undefined;
  const quoteTime = prices?.retrievedAt;
  const priceMatched =
    prices &&
    prices.status !== 'error' &&
    prices.retrievedAt &&
    matchesMarketQuery({ ...prices, retrievedAt: prices.retrievedAt }, priceArgs);
  const evidence = listings.map((listing) => {
    const row = priceMatched ? prices.data.find((p) => p.symbol === listing.symbol) : undefined;
    const usable =
      row &&
      quoteTime &&
      row.currency === 'USD' &&
      (prices?.source.market === undefined || prices.source.market === listing.market) &&
      (prices?.source.isinCode === undefined || prices.source.isinCode === listing.isinCode) &&
      (row.market === undefined || row.market === listing.market) &&
      (row.isinCode === undefined || row.isinCode === listing.isinCode) &&
      !(
        validTime(row.timestamp) &&
        (laterThan(row.timestamp, reportAt) || laterThan(row.timestamp, quoteTime))
      );
    return {
      ...listing,
      identityRetrievedAt: identities.get(listing.symbol),
      tradingAmountUSD: amounts.get(listing.symbol) ?? null,
      ...dailyBars(listing, batch, calendar, through),
      quote: usable
        ? {
            lastPrice: row.lastPrice,
            currency: row.currency,
            timestamp: row.timestamp ?? null,
            priceAge: row.priceAge,
            session: 'unknown',
            retrievedAt: quoteTime,
          }
        : null,
      quoteGap: usable ? null : (prices?.error ?? 'QUOTE_UNCONFIRMED'),
    };
  });
  return {
    reportAt,
    tradeDate,
    calendar: {
      provider: 'tossinvest',
      endpoint: '/api/v1/market-calendar/US',
      retrievedAt: calendar.retrievedAt,
      regularMarket: days.get(tradeDate),
      weeks,
      nextRegularClose,
      gap: 'reason' in calendar ? calendar.reason : null,
    },
    ranking: {
      provider: 'tossinvest',
      endpoint: '/api/v1/rankings',
      type: 'MARKET_TRADING_AMOUNT',
      duration: '1d',
      marketCountry: 'US',
      count: 20,
      rankedAt: ranking.rankedAt,
      retrievedAt: rankingRetrievedAt,
      error: 'reason' in ranking ? ranking.reason : null,
      omissions: ranking.rankingOmissions.map(({ reason, rank, index }) => ({
        reason,
        rank,
        index,
      })),
      held: ranking.held,
    },
    sources: {
      identity: 'tossinvest /api/v1/stocks',
      bars: 'tossinvest /api/v1/candles · 1d adjusted',
      quote: 'tossinvest /api/v1/prices',
      earnings: 'SEC EDGAR 발행사 공시',
    },
    listings: await listingEarnings(calendar, evidence),
  };
}
export type MarketEvidence = Awaited<ReturnType<typeof collectMarketEvidence>>;
