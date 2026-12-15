import { dailyBarEvidence } from './daily-bar-evidence.ts';
import { parseSessionInterval, usDate, validDate } from './toss-sessions.ts';
import { isinPattern, usMarkets } from './toss-stock.ts';
import { laterThan, nonblankText, record, symbolPattern, validTime } from './toss-values.ts';

type Row = Record<string, unknown>;
type Result = { status: string; source: Row; data: Row[]; omissions: Row[]; retrievedAt?: string };

export function selectTradingUniverse(results: Result[]) {
  const listings: {
    symbol: string;
    name: string;
    market: string;
    isinCode: string | null;
    securityType: string;
    reason: string;
    identityCoverageComplete: boolean;
    coverageTimes: (string | undefined)[];
  }[] = [];
  const coverage: { market: string; status: string; omissions: Row[] }[] = [];
  for (const market of usMarkets) {
    const matching = results.filter((result) => result.source.market === market);
    const result = matching[0];
    if (
      matching.length !== 1 ||
      result.source.provider !== 'tossinvest' ||
      result.source.endpoint !== '/api/v1/stocks/all' ||
      result.source.status !== 'ACTIVE' ||
      Object.hasOwn(result.source, 'securityType') ||
      Object.hasOwn(result.source, 'commonShare') ||
      !['success', 'partial'].includes(result.status)
    ) {
      coverage.push({ market, status: 'unavailable', omissions: [] });
      continue;
    }
    const omissions = [...result.omissions];
    for (const row of result.data) {
      if (
        !record(row) ||
        typeof row.symbol !== 'string' ||
        !symbolPattern.test(row.symbol) ||
        !nonblankText(row.name) ||
        typeof row.securityType !== 'string' ||
        typeof row.isCommonShare !== 'boolean' ||
        typeof row.isinCode !== 'string' ||
        (row.isinCode !== '' && !isinPattern.test(row.isinCode))
      ) {
        omissions.push({ reason: 'invalid_item' });
        continue;
      }
      let reason = 'INELIGIBLE_TYPE';
      if (isStockType(row.securityType) && row.isCommonShare) reason = 'COMMON_SHARE';
      else if (['ETF', 'FOREIGN_ETF'].includes(row.securityType))
        reason = 'ETF_ELIGIBILITY_UNCONFIRMED';
      else if (
        ![
          'STOCK',
          'FOREIGN_STOCK',
          'DEPOSITARY_RECEIPT',
          'INFRASTRUCTURE_FUND',
          'REIT',
          'ETN',
          'STOCK_WARRANTS',
        ].includes(row.securityType)
      )
        reason = 'TYPE_UNCONFIRMED';
      listings.push({
        symbol: row.symbol,
        name: row.name,
        market,
        isinCode: row.isinCode || null,
        securityType: row.securityType,
        reason,
        identityCoverageComplete: false,
        coverageTimes: [],
      });
    }
    coverage.push({
      market,
      status: result.status === 'success' && !omissions.length ? 'complete' : 'partial',
      omissions,
    });
  }
  const symbols = new Map<string, number>();
  for (const row of listings)
    symbols.set(row.symbol.toUpperCase(), (symbols.get(row.symbol.toUpperCase()) ?? 0) + 1);
  for (const row of listings)
    if (symbols.get(row.symbol.toUpperCase()) !== 1) row.reason = 'IDENTITY_AMBIGUOUS';
  for (const row of listings) {
    row.identityCoverageComplete = coverage.every((entry) => entry.status === 'complete');
    row.coverageTimes = results.map((result) => result.retrievedAt);
  }
  return { listings, coverage };
}

export function isStockType(securityType: string) {
  return securityType === 'STOCK' || securityType === 'FOREIGN_STOCK';
}

export function hasShortListingHistory(firstDay: string, completedDates: readonly string[]) {
  return (
    completedDates.length === 120 &&
    completedDates.includes(firstDay) &&
    completedDates.some((date) => date < firstDay)
  );
}

export function assessTradingHistory(
  listing: { symbol: string; market: string; isinCode: string | null },
  pages: { through: string; batch: Parameters<typeof dailyBarEvidence>[1] }[],
  dates: readonly string[],
  sessions: ReadonlyMap<string, { endTime: string } | null | undefined>,
) {
  if (
    dates.length < 120 ||
    dates.some(
      (date, i) => !validDate(date) || (i > 0 && date <= dates[i - 1]) || !sessions.get(date),
    )
  )
    return { reason: 'CALENDAR_UNCONFIRMED', secured: 0, missingDates: [...dates] };
  const secured = new Set<string>();
  const invalid = new Set<string>();
  for (const { through, batch } of pages) {
    const evidence = dailyBarEvidence(
      listing,
      batch,
      through,
      dates,
      sessions,
      'CANDLE_RESULT_UNAVAILABLE',
    );
    if (evidence.reason)
      return {
        reason: evidence.reason,
        secured: secured.size,
        missingDates: dates.filter((date) => !secured.has(date)),
      };
    for (const date of evidence.excluded.keys()) invalid.add(date);
    for (const date of evidence.bars.keys()) {
      if (secured.has(date)) invalid.add(date);
      secured.add(date);
    }
  }
  for (const date of invalid) secured.delete(date);
  const missingDates = dates.filter((date) => !secured.has(date));
  const recentMissing = dates.slice(-20).some((date) => !secured.has(date));
  const reason = recentMissing
    ? 'RECENT_BAR_MISSING'
    : secured.size < 120
      ? 'INSUFFICIENT_HISTORY'
      : 'SUFFICIENT_HISTORY';
  return { reason, secured: secured.size, missingDates };
}

export function completedTradingDays(
  calendar: (Result & { retrievedAt: string })[],
  asOf: string,
  count = 120,
) {
  const dates: string[] = [];
  const sessions = new Map<string, { endTime: string }>();
  const unconfirmed = { reason: 'CALENDAR_UNCONFIRMED', dates, sessions };
  if (!validTime(asOf) || !Number.isSafeInteger(count) || count < 120) return unconfirmed;
  let date = usDate.format(new Date(asOf));
  for (let i = 0; i < calendar.length && dates.length < count; i++) {
    const matches = calendar.filter((row) => row.source.date === date);
    const result = matches[0];
    if (
      matches.length !== 1 ||
      result.source.provider !== 'tossinvest' ||
      result.source.endpoint !== '/api/v1/market-calendar/US' ||
      !['success', 'partial'].includes(result.status) ||
      !validTime(result.retrievedAt) ||
      laterThan(result.retrievedAt, asOf) ||
      result.data.length !== 1 ||
      !record(result.data[0].today) ||
      result.data[0].today.date !== date
    )
      return unconfirmed;
    const regular = result.data[0].today.regularMarket;
    if (regular !== null) {
      const interval = parseSessionInterval(regular, date, 'regularMarket');
      if (typeof interval === 'string') return unconfirmed;
      if (!laterThan(interval.endTime, asOf)) {
        dates.unshift(date);
        sessions.set(date, interval);
      }
    }
    date = new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  }
  return dates.length === count ? { reason: null, dates, sessions } : unconfirmed;
}

export function classifyEtf(
  listing: { symbol: string; market: string; isinCode: string | null },
  evidence: Row[],
  asOf: string,
) {
  if (!validTime(asOf)) return 'ETF_ELIGIBILITY_UNCONFIRMED';
  const date = usDate.format(new Date(asOf));
  const matching = evidence.filter(
    (row) =>
      row.symbol === listing.symbol &&
      row.market === listing.market &&
      row.isinCode === listing.isinCode &&
      validDate(row.validFrom) &&
      validDate(row.validThrough) &&
      row.validFrom <= date &&
      date <= row.validThrough &&
      validTime(row.observedAt) &&
      !laterThan(row.observedAt, asOf),
  );
  if (matching.length !== 1) return 'ETF_ELIGIBILITY_UNCONFIRMED';
  const item = matching[0];
  if (
    !nonblankText(item.source) ||
    typeof item.leveraged !== 'boolean' ||
    typeof item.inverse !== 'boolean'
  )
    return 'ETF_ELIGIBILITY_UNCONFIRMED';
  if (item.leveraged || item.inverse) return 'INELIGIBLE_ETF';
  return ['ordinary_equity', 'sector_equity', 'theme_equity'].includes(String(item.category))
    ? 'ELIGIBLE_ETF'
    : 'ETF_ELIGIBILITY_UNCONFIRMED';
}

export function evaluateTradingListing(
  listing: ReturnType<typeof selectTradingUniverse>['listings'][number],
  calendar: (Result & { retrievedAt: string })[],
  asOf: string,
  pages: { through: string; batch: Parameters<typeof dailyBarEvidence>[1] }[],
  etfEvidence: Row[],
  calendarDays = 120,
  exploratoryCurrentList = false,
) {
  let eligibility = listing.reason;
  if (eligibility === 'ETF_ELIGIBILITY_UNCONFIRMED')
    eligibility = classifyEtf(listing, etfEvidence, asOf);
  if (eligibility !== 'COMMON_SHARE' && eligibility !== 'ELIGIBLE_ETF')
    return { eligible: false, reason: eligibility };
  if (!listing.identityCoverageComplete) return { eligible: false, reason: 'IDENTITY_UNCONFIRMED' };
  if (
    !validTime(asOf) ||
    listing.coverageTimes.length !== usMarkets.size ||
    listing.coverageTimes.some(
      (time) => !validTime(time) || (!exploratoryCurrentList && laterThan(time, asOf)),
    )
  )
    return { eligible: false, reason: 'LISTING_TIME_UNCONFIRMED' };
  const coverage = completedTradingDays(calendar, asOf, calendarDays);
  if (coverage.reason) return { eligible: false, reason: coverage.reason };
  if (
    pages.some(({ batch }) => !validTime(batch.retrievedAt) || laterThan(batch.retrievedAt, asOf))
  )
    return { eligible: false, reason: 'CANDLE_TIME_UNCONFIRMED' };
  const history = assessTradingHistory(listing, pages, coverage.dates, coverage.sessions);
  return { eligible: history.reason === 'SUFFICIENT_HISTORY', ...history };
}
