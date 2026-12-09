import { listingEarnings } from './candidate-earnings.ts';
import { market, rankedListings, type reportCalendar } from './candidate-report.ts';
import { matchesMarketQuery } from './dot-mcp-tools.ts';
import { collectAccount } from './investment-report-account.ts';
import { candleQuery, candleResult } from './toss-candles.ts';
import { isinPattern, securityTypes, usMarkets } from './toss-stock.ts';
import { laterThan, nonnegativeDecimal, record, validTime } from './toss-values.ts';

type Calendar = ReturnType<typeof reportCalendar>;
type Listing = ReturnType<typeof rankedListings>['eligible'][number];
type Result = ReturnType<typeof market>;
const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });

function dailyBars(
  listing: Pick<Listing, 'symbol' | 'market' | 'isinCode'>,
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
  const amounts = new Map<string, string>();
  let rankingRetrievedAt: string | null = null;
  const stocks = new Map<string, Result>();
  function read(...args: string[]): Result {
    const cached = args[0] === 'stock' && stocks.get(args[1]);
    if (cached) return cached;
    const result = market(...args);
    if (args[0] === 'stock') stocks.set(args[1], result);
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
      ) {
        const failed = { ...result, status: 'error', error: 'IDENTITY_UNCONFIRMED', data: [] };
        stocks.set(args[1], failed);
        return failed;
      }
    }
    return result;
  }
  const ranking = rankedListings(read, (type) => securityTypes.has(type));
  const { rows, ...coverage } = collectAccount();
  const holdings: Omit<(typeof rows)[number], 'name'>[] = [];
  const deferred: { symbol: string; reason: string }[] = [];
  const listings: (Omit<Listing, 'rank' | 'securityType'> & {
    rank: number | null;
    securityType: string | null;
  })[] = [...ranking.eligible];
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { symbol } of rows) {
    if (seen.has(symbol.toUpperCase())) duplicates.add(symbol.toUpperCase());
    seen.add(symbol.toUpperCase());
  }
  for (const { name, ...holding } of rows) {
    const { symbol } = holding;
    const result = read('stock', symbol);
    const stock = result.data[0];
    if (
      duplicates.has(symbol.toUpperCase()) ||
      result.status === 'error' ||
      result.omissions.some((o) => o.reason !== 'type_unknown') ||
      !stock ||
      stock.symbol !== symbol ||
      stock.name !== name ||
      stock.status !== 'ACTIVE' ||
      typeof stock.market !== 'string' ||
      !usMarkets.has(stock.market) ||
      !(
        stock.securityType === null ||
        (typeof stock.securityType === 'string' && securityTypes.has(stock.securityType))
      ) ||
      !(stock.isinCode === null || typeof stock.isinCode === 'string')
    ) {
      if (!deferred.some((row) => row.symbol === symbol))
        deferred.push({ symbol, reason: result.error ?? 'HOLDING_IDENTITY_UNCONFIRMED' });
      continue;
    }
    holdings.push(holding);
    if (
      !listings.some(
        (l) => l.symbol === symbol && l.market === stock.market && l.isinCode === stock.isinCode,
      )
    )
      listings.push({
        symbol,
        name,
        market: stock.market,
        isinCode: stock.isinCode,
        securityType: stock.securityType,
        rank: null,
      });
  }
  const account = { ...coverage, holdings, deferred };
  const through = calendar.status === 'open' ? weeks.at(-1)?.at(-1) : undefined;
  function collectBatch(group: typeof listings) {
    const symbols = group.map((l) => l.symbol).join(',');
    const batch = through
      ? market('candles-batch', symbols, 'count=100', 'adjusted=true', 'date=' + through)
      : undefined;
    const priceArgs = ['prices', symbols];
    const prices = market(...priceArgs);
    const quoteTime = prices.retrievedAt;
    const priceMatched =
      prices.status !== 'error' &&
      prices.retrievedAt &&
      matchesMarketQuery({ ...prices, retrievedAt: prices.retrievedAt }, priceArgs);
    return group.map((listing) => {
      const row = priceMatched ? prices.data.find((p) => p.symbol === listing.symbol) : undefined;
      const usable =
        row &&
        quoteTime &&
        row.currency === 'USD' &&
        (prices.source.market === undefined || prices.source.market === listing.market) &&
        (prices.source.isinCode === undefined || prices.source.isinCode === listing.isinCode) &&
        (row.market === undefined || row.market === listing.market) &&
        (row.isinCode === undefined || row.isinCode === listing.isinCode) &&
        !(
          validTime(row.timestamp) &&
          (laterThan(row.timestamp, reportAt) || laterThan(row.timestamp, quoteTime))
        );
      return {
        ...listing,
        identityRetrievedAt: stocks.get(listing.symbol)?.retrievedAt,
        tradingAmountUSD: listing.rank === null ? null : (amounts.get(listing.symbol) ?? null),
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
        quoteGap: usable ? null : (prices.error ?? 'QUOTE_UNCONFIRMED'),
      };
    });
  }
  const evidence = [];
  for (let i = 0; i < listings.length; i += 20)
    evidence.push(...collectBatch(listings.slice(i, i + 20)));
  return {
    account,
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
