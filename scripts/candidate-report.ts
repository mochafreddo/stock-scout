import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { matchesRankingSource } from './toss-discovery.ts';
import { matchesSessionQuery, parseSessionInterval, validDate } from './toss-sessions.ts';
import { usMarkets } from './toss-stock.ts';
import {
  compareNonnegativeDecimals,
  laterThan,
  nonnegativeDecimal,
  record,
  symbolPattern,
  validTime,
} from './toss-values.ts';

export const newYork = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });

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
  // Let the CLI finish its 60s / 120s budget and release shared locks before the outer timeout.
  if (remainingMs < (args[0] === 'candles-batch' ? 130_000 : 70_000))
    return unavailable(budgetExhausted);
  const script =
    process.env.STOCK_SCOUT_MARKET_CLI ?? fileURLToPath(new URL('./toss.ts', import.meta.url));
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: Math.min(130_000, remainingMs),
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
    return {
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
  } catch {
    return unavailable(
      result.error &&
        'code' in result.error &&
        result.error.code === 'ETIMEDOUT' &&
        remainingMs <= 130_000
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

const priceFields = ['openPrice', 'highPrice', 'lowPrice', 'closePrice', 'volume'] as const;
function evaluateBars(
  listing: Listing,
  item: Row | undefined,
  fallbackReason: string,
  weeks: string[][],
  sessions: Map<string, { endTime: string } | null | undefined>,
  coverage: CandleCoverage[],
): { held?: Held; candidate?: Candidate } {
  const { rank, symbol } = listing;
  const required = weeks.flat();
  const observation: CandleCoverage = {
    symbol,
    status: typeof item?.status === 'string' ? item.status : 'unavailable',
    olderPages: 'unknown',
    required: required.length,
    secured: 0,
    providerFinality: [],
    omissions: Array.isArray(item?.omissions) ? item.omissions.filter(record) : [],
  };
  coverage.push(observation);
  function hold(reason: string, missingDates?: string[]) {
    return { held: { rank, symbol, reason, ...(missingDates ? { missingDates } : {}) } };
  }
  if (!item || !['success', 'partial'].includes(observation.status)) {
    const code =
      item?.status === 'not_queried' ? item.reason : record(item?.error) ? item.error.code : null;
    return hold(typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : fallbackReason);
  }
  const { source, retrievedAt, page } = item;
  if (
    !record(source) ||
    source.symbol !== symbol ||
    source.market !== listing.market ||
    source.adjusted !== true ||
    source.interval !== '1d' ||
    !validTime(retrievedAt) ||
    !Array.isArray(item.data)
  )
    return hold('CANDLE_SOURCE_UNCONFIRMED');
  if (record(page))
    observation.olderPages =
      page.nextBefore === null ? 'no' : validTime(page.nextBefore) ? 'yes' : 'unknown';
  const bars = new Map<string, Row>();
  const conflicts = new Set<string>();
  const unclosedDates = new Set<string>();
  let currency: string | undefined;
  for (const row of item.data) {
    if (!record(row) || !validTime(row.timestamp)) return hold('INVALID_BAR');
    const date = newYork.format(new Date(row.timestamp));
    if (!required.includes(date)) continue;
    observation.providerFinality.push({
      date,
      completion: row.completion,
      inProgress: row.inProgress,
    });
    const scheduled = sessions.get(date);
    if (!scheduled || laterThan(scheduled.endTime, retrievedAt)) {
      unclosedDates.add(date);
      continue;
    }
    if (
      !priceFields.every((key) => nonnegativeDecimal(row[key])) ||
      typeof row.currency !== 'string'
    )
      return hold('INVALID_BAR');
    if (currency !== undefined && row.currency !== currency) return hold('CURRENCY_CONFLICT');
    currency = row.currency;
    const previous = bars.get(date);
    if (
      previous &&
      priceFields.some(
        (key) => compareNonnegativeDecimals(String(previous[key]), String(row[key])) !== 0,
      )
    )
      conflicts.add(date);
    bars.set(date, row);
  }
  observation.secured = bars.size - conflicts.size;
  const missing = required.filter((date) => !bars.has(date));
  if (conflicts.size || unclosedDates.size)
    return {
      held: {
        rank,
        symbol,
        reason: conflicts.size ? 'CONFLICTING_BAR' : 'UNCLOSED_AT_RETRIEVAL',
        missingDates: missing,
        conflictingDates: [...conflicts],
        unclosedDates: [...unclosedDates],
      },
    };
  if (missing.length || currency === undefined) return hold('MISSING_BAR', missing);
  const closes = weeks.map((week) => String(bars.get(week[week.length - 1])?.closePrice));
  if (
    compareNonnegativeDecimals(closes[0], closes[1]) < 0 &&
    compareNonnegativeDecimals(closes[1], closes[2]) < 0
  )
    return { candidate: { ...listing, closes, currency, retrievedAt } };
  return {};
}

export function reportCalendar(reportAt: string, read = market) {
  const tradeDate = newYork.format(new Date(reportAt));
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
) {
  const eligible: Listing[] = [];
  const report = {
    eligible,
    rankedAt: null as string | null,
    held: [] as Held[],
    rankingOmissions: [] as Row[],
    rankingUsableCount: 0,
  };
  const rankings = read('rankings', 'MARKET_TRADING_AMOUNT', '1d', '20');
  if (rankings.status === 'error' || rankings.data.length > 20)
    return { ...report, status: 'deferred', reason: rankings.error ?? 'RANKINGS_UNAVAILABLE' };
  report.rankedAt = validTime(rankings.source.rankedAt) ? rankings.source.rankedAt : null;
  report.rankingOmissions = rankings.omissions;
  const ranked: { rank: number; symbol: string }[] = [];
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { rank, symbol } of rankings.data) {
    if (
      typeof rank !== 'number' ||
      !Number.isSafeInteger(rank) ||
      rank < 1 ||
      typeof symbol !== 'string' ||
      !symbolPattern.test(symbol)
    )
      return { ...report, status: 'deferred', reason: 'INVALID_RANKING' };
    if (rank > 20) {
      report.rankingOmissions.push({ reason: 'rank_outside_requested_range', rank });
      continue;
    }
    ranked.push({ rank, symbol });
    const key = symbol.toUpperCase();
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  report.rankingUsableCount = ranked.length;
  for (const { rank, symbol } of ranked) {
    if (duplicates.has(symbol.toUpperCase())) {
      report.held.push({ rank, symbol, reason: 'DUPLICATE_SYMBOL' });
      continue;
    }
    const result = read('stock', symbol);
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
      rank,
      symbol,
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
  return read('candles-batch', symbols, 'count=100', 'adjusted=true', 'date=' + through);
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
  const { eligible, ...ranking } = rankedListings(market, (type) =>
    ['STOCK', 'FOREIGN_STOCK'].includes(type),
  );
  Object.assign(report, ranking);
  if (ranking.status === 'deferred') return report;
  if (eligible.length) {
    const newestWeek = report.weeks[2];
    const symbols = eligible.map((listing) => listing.symbol).join(',');
    const batch = adjustedBars(symbols, newestWeek[newestWeek.length - 1]);
    for (const listing of eligible) {
      const items = batch.data.filter((item) => item.symbol === listing.symbol);
      const result = evaluateBars(
        listing,
        items.length === 1 ? items[0] : undefined,
        batch.error ?? 'CANDLE_RESULT_UNAVAILABLE',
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
