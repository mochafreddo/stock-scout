import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { adjustedBarOptions, dailyBarEvidence } from './daily-bar-evidence.ts';
import { matchesRankingSource, rankingsEndpoint } from './toss-discovery.ts';
import { matchesSessionQuery, parseSessionInterval, usDate, validDate } from './toss-sessions.ts';
import { isinPattern, matchesStockQuery, stockQuery, usMarkets } from './toss-stock.ts';
import {
  compareNonnegativeDecimals,
  laterThan,
  nonnegativeDecimal,
  record,
  symbolPattern,
  validTime,
} from './toss-values.ts';

type Row = Record<string, unknown>;
type MarketResult = {
  retrievedAt: string | null;
  status: string;
  data: Row[];
  source: Row;
  omissions: Row[];
  error: string | null;
};
export const budgetExhausted = 'COLLECTION_BUDGET_EXHAUSTED';

function unavailable(error: string): MarketResult {
  return { retrievedAt: null, status: 'error', data: [], source: {}, omissions: [], error };
}

export function marketWithin(remainingMs: number, ...args: string[]): MarketResult {
  const maxCliTimeoutMs = 130_000;
  const minimumWithLockCleanupMs = args[0] === 'candles-batch' ? maxCliTimeoutMs : 70_000;
  if (remainingMs < minimumWithLockCleanupMs) return unavailable(budgetExhausted);
  const script =
    process.env.STOCK_SCOUT_MARKET_CLI ?? fileURLToPath(new URL('./toss.ts', import.meta.url));
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: Math.min(maxCliTimeoutMs, remainingMs),
    killSignal: 'SIGKILL',
  });
  try {
    const value: unknown = JSON.parse(result.stdout);
    if (
      result.status === null ||
      ![0, 1, 2].includes(result.status) ||
      !record(value) ||
      value.version !== 1 ||
      value.status !== ['success', 'error', 'partial'][result.status] ||
      !Array.isArray(value.data) ||
      !value.data.every(record) ||
      !record(value.source) ||
      value.source.provider !== 'tossinvest' ||
      !validTime(value.retrievedAt) ||
      (value.status !== 'error' &&
        (value.error !== undefined ||
          !Array.isArray(value.omissions) ||
          (args[0] === 'sessions' &&
            !matchesSessionQuery(value.source, value.data, value.status, args[1])) ||
          (args[0] === 'rankings' &&
            !matchesRankingSource(value.source, args[1], args.slice(2))))) ||
      (value.status === 'error' &&
        value.data.length > 0 &&
        (args[0] !== 'candles-batch' ||
          !value.data.every((row) => row.status === 'error' || row.status === 'not_queried')))
    )
      throw new Error();
    const response: MarketResult = {
      retrievedAt: value.retrievedAt,
      status: value.status,
      data: value.data,
      source: value.source,
      omissions: Array.isArray(value.omissions) ? value.omissions.filter(record) : [],
      error:
        record(value.error) &&
        typeof value.error.code === 'string' &&
        /^[A-Z][A-Z0-9_]*$/.test(value.error.code)
          ? value.error.code
          : null,
    };
    if (args[0] === 'stock' && response.status !== 'error') {
      const stock = response.data[0];
      if (
        !matchesStockQuery(response, stockQuery(args[1], args.slice(2))) ||
        ['symbol', 'market', 'isinCode'].some(
          (key) => response.source[key] !== undefined && response.source[key] !== stock[key],
        ) ||
        (stock.isinCode !== null &&
          !(typeof stock.isinCode === 'string' && isinPattern.test(stock.isinCode)))
      )
        return { ...response, status: 'error', data: [], error: 'IDENTITY_UNCONFIRMED' };
    }
    return response;
  } catch {
    return unavailable(
      result.error &&
        'code' in result.error &&
        result.error.code === 'ETIMEDOUT' &&
        remainingMs <= maxCliTimeoutMs
        ? budgetExhausted
        : 'CLI_RESULT_UNAVAILABLE',
    );
  }
}

export function market(...args: string[]) {
  return marketWithin(Infinity, ...args);
}

function shiftDate(date: string, offset: number) {
  const shifted = new Date(date + 'T00:00:00Z');
  shifted.setUTCDate(shifted.getUTCDate() + offset);
  return shifted.toISOString().slice(0, 10);
}

function session(day: unknown, date: string) {
  if (!record(day) || day.date !== date) return;
  if (day.regularMarket === null) return null;
  const interval = parseSessionInterval(day.regularMarket, date, 'regularMarket');
  return typeof interval === 'string' ? undefined : interval;
}

type Candidate = {
  rank: number;
  symbol: string;
  name: string;
  market: string;
  isinCode: string | null;
  securityType: string;
  closes: string[];
  currency: string;
  retrievedAt: string;
};
type Held = {
  rank: number;
  symbol: string;
  reason: string;
  missingDates?: string[];
  unclosedDates?: string[];
  conflictingDates?: string[];
};
type Listing = Omit<Candidate, 'closes' | 'currency' | 'retrievedAt'>;
type CandleCoverage = {
  symbol: string;
  status: string;
  olderPages: 'yes' | 'no' | 'unknown';
  required: number;
  secured: number;
  providerFinality: { date: string; completion: unknown; inProgress: unknown }[];
  omissions: Row[];
};

function evaluateBars(
  listing: Listing,
  batch: MarketResult,
  through: string,
  weeks: string[][],
  sessions: Map<string, { endTime: string } | null | undefined>,
  coverage: CandleCoverage[],
): { held?: Held; candidate?: Candidate } {
  const { rank, symbol } = listing;
  const required = weeks.flat();
  const evidence = dailyBarEvidence(
    listing,
    batch,
    through,
    required,
    sessions,
    'CANDLE_RESULT_UNAVAILABLE',
  );
  const { bars, excluded, reason, retrievedAt } = evidence;
  coverage.push({
    symbol,
    status: evidence.status,
    olderPages: evidence.olderPages,
    required: required.length,
    secured: bars.size,
    providerFinality: evidence.providerFinality,
    omissions: [
      ...evidence.omissions,
      ...[...excluded].map(([date, reason]) => ({ date, reason })),
    ],
  });
  if (reason !== null) return { held: { rank, symbol, reason } };

  const missingDates = required.filter((date) => !bars.has(date));
  const conflictingDates = missingDates.filter((date) => excluded.get(date) === 'CONFLICTING_BAR');
  const unclosedDates = missingDates.filter(
    (date) => excluded.get(date) === 'UNCLOSED_AT_RETRIEVAL',
  );
  const disposition = conflictingDates.length
    ? 'CONFLICTING_BAR'
    : unclosedDates.length
      ? 'UNCLOSED_AT_RETRIEVAL'
      : missingDates.map((date) => excluded.get(date)).find(Boolean);
  if (disposition)
    return {
      held: { rank, symbol, reason: disposition, missingDates, conflictingDates, unclosedDates },
    };
  const currencies = new Set([...bars.values()].map((bar) => bar.currency));
  if (currencies.size > 1) return { held: { rank, symbol, reason: 'CURRENCY_CONFLICT' } };
  const [currency] = currencies;
  if (missingDates.length || currency === undefined)
    return { held: { rank, symbol, reason: 'MISSING_BAR', missingDates } };
  const closes = weeks.map((week) => {
    const bar = bars.get(week[week.length - 1]);
    assert(bar);
    return bar.closePrice;
  });
  if (
    compareNonnegativeDecimals(closes[0], closes[1]) < 0 &&
    compareNonnegativeDecimals(closes[1], closes[2]) < 0
  )
    return { candidate: { ...listing, closes, currency, retrievedAt } };
  return {};
}

export function reportCalendar(reportAt: string, read = market) {
  const tradeDate = usDate.format(new Date(reportAt));
  const days = new Map<string, ReturnType<typeof session>>();
  const response = read('sessions', tradeDate);
  const calendar = response.data[0];
  const report = {
    days,
    reportAt,
    tradeDate,
    retrievedAt: response.retrievedAt,
    nextRegularClose: null as string | null,
    weeks: [] as string[][],
  };
  const today = response.status === 'error' ? undefined : session(calendar?.today, tradeDate);
  if (today === null) return { ...report, status: 'closed' };
  if (!today)
    return {
      ...report,
      status: 'deferred',
      reason: response.error ?? 'SCHEDULE_UNKNOWN',
      date: tradeDate,
    };
  days.set(tradeDate, today);
  const next = calendar.nextBusinessDay;
  if (laterThan(today.startTime, reportAt)) report.nextRegularClose = today.endTime;
  else if (record(next) && validDate(next.date) && next.date > tradeDate)
    report.nextRegularClose = session(next, next.date)?.endTime ?? null;
  function regular(date: string) {
    if (days.has(date)) return days.get(date);
    const result = read('sessions', date);
    const interval = result.status === 'error' ? undefined : session(result.data[0]?.today, date);
    days.set(date, interval);
    return interval;
  }
  const weekday = (new Date(tradeDate + 'T00:00:00Z').getUTCDay() + 6) % 7;
  const monday = shiftDate(tradeDate, -weekday);
  let lastWeek = monday;
  if (laterThan(today.endTime, reportAt)) lastWeek = shiftDate(monday, -7);
  else {
    for (let offset = weekday + 1; offset < 5; offset++) {
      const date = shiftDate(monday, offset);
      const interval = regular(date);
      if (interval === undefined)
        return { ...report, status: 'deferred', reason: 'SCHEDULE_UNKNOWN', date };
      if (interval) {
        lastWeek = shiftDate(monday, -7);
        break;
      }
    }
  }
  for (const start of [-14, -7, 0]) {
    const week: string[] = [];
    for (let offset = 0; offset < 5; offset++) {
      const date = shiftDate(lastWeek, start + offset);
      const interval = regular(date);
      if (interval === undefined)
        return { ...report, status: 'deferred', reason: 'SCHEDULE_UNKNOWN', date };
      if (interval) week.push(date);
    }
    if (!week.length)
      return {
        ...report,
        status: 'deferred',
        reason: 'NO_WEEKLY_CLOSE',
        date: shiftDate(lastWeek, start),
      };
    report.weeks.push(week);
  }
  return { ...report, status: 'open' };
}

export function rankedListings(
  read: typeof market,
  acceptsType: (securityType: string) => boolean,
  {
    timeValidation,
    readStock = (symbol) => read('stock', symbol),
  }: { timeValidation?: { asOf?: string }; readStock?: (symbol: string) => MarketResult } = {},
) {
  const source = {
    provider: 'tossinvest',
    endpoint: rankingsEndpoint,
    type: 'MARKET_TRADING_AMOUNT',
    duration: '1d',
    marketCountry: 'US',
    count: 20,
  };
  const rankings = read('rankings', source.type, source.duration, String(source.count));
  const retrievedAt = rankings.status === 'error' ? null : rankings.retrievedAt;
  const rankedAt = validTime(rankings.source.rankedAt) ? rankings.source.rankedAt : null;
  const eligible: (Listing & { tradingAmountUSD: string | null })[] = [];
  const report = {
    eligible,
    source: { ...source, retrievedAt },
    rankedAt: null as string | null,
    held: [] as Held[],
    rankingOmissions: [] as Row[],
    rankingUsableCount: 0,
  };
  if (
    timeValidation &&
    rankedAt !== null &&
    retrievedAt !== null &&
    (laterThan(rankedAt, retrievedAt) ||
      (timeValidation.asOf !== undefined && laterThan(rankedAt, timeValidation.asOf)))
  )
    return { ...report, status: 'deferred', reason: 'RANKING_TIME_UNCONFIRMED' };
  if (rankings.status === 'error' || rankings.data.length > source.count)
    return { ...report, status: 'deferred', reason: rankings.error ?? 'RANKINGS_UNAVAILABLE' };
  report.rankedAt = rankedAt;
  report.rankingOmissions = rankings.omissions;
  const ranked: { rank: number; symbol: string; tradingAmountUSD: string | null }[] = [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { rank, symbol, currency, tradingAmount } of rankings.data) {
    if (
      typeof rank !== 'number' ||
      !Number.isSafeInteger(rank) ||
      rank < 1 ||
      typeof symbol !== 'string' ||
      !symbolPattern.test(symbol)
    )
      return { ...report, status: 'deferred', reason: 'INVALID_RANKING' };
    if (rank > source.count) {
      report.rankingOmissions.push({ reason: 'rank_outside_requested_range', rank });
      continue;
    }
    ranked.push({
      rank,
      symbol,
      tradingAmountUSD:
        currency === 'USD' && nonnegativeDecimal(tradingAmount) ? tradingAmount : null,
    });
    const key = symbol.toUpperCase();
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  report.rankingUsableCount = ranked.length;
  for (const row of ranked) {
    const { rank, symbol } = row;
    if (duplicates.has(symbol.toUpperCase())) {
      report.held.push({ rank, symbol, reason: 'DUPLICATE_SYMBOL' });
      continue;
    }
    const result = readStock(symbol);
    const stock = result.data[0];
    if (
      result.status !== 'success' ||
      result.data.length !== 1 ||
      stock.symbol !== symbol ||
      typeof stock.market !== 'string' ||
      typeof stock.securityType !== 'string' ||
      typeof stock.name !== 'string' ||
      !(stock.isinCode === null || typeof stock.isinCode === 'string')
    ) {
      report.held.push({ rank, symbol, reason: result.error ?? 'IDENTITY_UNCONFIRMED' });
      continue;
    }
    if (!usMarkets.has(stock.market) || !acceptsType(stock.securityType)) continue;
    if (stock.status === 'SCHEDULED' || stock.status === 'DELISTED') continue;
    if (stock.status !== 'ACTIVE') {
      report.held.push({ rank, symbol, reason: 'LISTING_STATUS_UNKNOWN' });
      continue;
    }
    eligible.push({
      ...row,
      name: stock.name,
      market: stock.market,
      securityType: stock.securityType,
      isinCode: stock.isinCode,
    });
  }
  eligible.sort((a, b) => a.rank - b.rank);
  return { ...report, status: 'ranked' };
}

export function adjustedBars(symbols: string, through: string, read = market) {
  return read('candles-batch', symbols, ...adjustedBarOptions(through));
}

export function candidateReport(reportAt: string) {
  const { days, retrievedAt: _retrievedAt, ...calendar } = reportCalendar(reportAt);
  const report = {
    ...calendar,
    rankedAt: null as string | null,
    candidates: [] as Candidate[],
    held: [] as Held[],
    rankingOmissions: [] as Row[],
    rankingUsableCount: 0,
    evaluatedCount: 0,
    candleCoverage: [] as CandleCoverage[],
  };
  if (calendar.status !== 'open') return report;
  const {
    eligible,
    source: _source,
    ...ranking
  } = rankedListings(market, (type) => ['STOCK', 'FOREIGN_STOCK'].includes(type));
  Object.assign(report, ranking);
  if (ranking.status === 'deferred') return report;
  if (eligible.length) {
    const newestWeek = report.weeks[2];
    const symbols = eligible.map((listing) => listing.symbol).join(',');
    const through = newestWeek[newestWeek.length - 1];
    const batch = adjustedBars(symbols, through);
    for (const { tradingAmountUSD: _tradingAmountUSD, ...listing } of eligible) {
      const result = evaluateBars(
        listing,
        batch,
        through,
        report.weeks,
        days,
        report.candleCoverage,
      );
      if (result.held) report.held.push(result.held);
      else {
        report.evaluatedCount++;
        if (result.candidate && report.candidates.length < 3)
          report.candidates.push(result.candidate);
      }
    }
  }
  return { ...report, status: 'evaluated' };
}
