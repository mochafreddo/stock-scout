import { validDate } from './toss-sessions.ts';
import { nonnegativeDecimal, positiveDecimal, symbolPattern } from './toss-values.ts';
import { compareMomentum, isCommonShareUniverse, momentumInputs } from './trading-strategy.ts';
import { hasShortListingHistory } from './trading-universe.ts';

type Bar = { date: string; closePrice: string; volume: string };
type Sample = {
  dates: string[];
  universe?: 'us_common_120' | 'us_three_market_common_120';
  rows: {
    market?: string;
    symbol: string;
    eligible: boolean;
    bars: Bar[];
    securityType?: string;
    isCommonShare?: boolean;
    firstTradingDay?: string;
    pagesComplete?: boolean;
    rechecked?: boolean;
  }[];
  population: number;
  fixedMs: number;
  batchesMs: number[];
  requests: number;
  elapsedMs: number;
};

const buyMarkets = new Set(['NYSE', 'NASDAQ', 'AMEX']);
const fixedRequests = 4 + 120;
const requestsPerSymbol = 2;
const minimumMs = (requests: number) => (requests - 1) * 1000;

export function measureTradingSample(input: Sample) {
  const threeMarkets = input.universe === 'us_three_market_common_120';
  const commonOnly = isCommonShareUniverse(input.universe);
  if (
    commonOnly &&
    (input.rows.length < 100 ||
      (threeMarkets && new Set(input.rows.map((row) => row.market)).size !== buyMarkets.size) ||
      input.rows.some(
        (row) =>
          (threeMarkets && !buyMarkets.has(row.market ?? '')) ||
          row.isCommonShare !== true ||
          !['STOCK', 'FOREIGN_STOCK'].includes(row.securityType ?? ''),
      ))
  ) {
    return { missing: ['sample_size'], ranking: null, projection: undefined };
  }
  if (
    input.rows.length !== 100 ||
    new Set(input.rows.map((r) => r.symbol.toUpperCase())).size !== 100 ||
    input.dates.length !== 120 ||
    input.rows.some((row) => !symbolPattern.test(row.symbol)) ||
    input.dates.some((d, i) => !validDate(d) || (i > 0 && d >= input.dates[i - 1]))
  )
    throw new Error('invalid sample');
  const { population, fixedMs, batchesMs, elapsedMs } = input;
  const processing = elapsedMs - fixedMs - batchesMs.reduce((sum, value) => sum + value, 0);
  if (
    batchesMs.length !== 10 ||
    ![population, fixedMs, elapsedMs, input.requests, ...batchesMs].every(
      (v) => Number.isSafeInteger(v) && v > 0,
    ) ||
    population < 100 ||
    fixedMs < minimumMs(fixedRequests) ||
    batchesMs.some((ms) => ms < minimumMs(10 * requestsPerSymbol)) ||
    input.requests < fixedRequests + 100 * requestsPerSymbol ||
    processing < 0 ||
    input.requests > 400 ||
    elapsedMs > 600000 ||
    elapsedMs < minimumMs(input.requests)
  )
    throw new Error('invalid measurement');
  let shortHistory = 0;
  let shortWithGaps = 0;
  const recheck: { symbol: string; through: string }[] = [];
  let missing20 = 0;
  let missing120 = 0;
  let unconfirmed = 0;
  const ranked = [];
  for (const row of input.rows) {
    const bars = new Map<string, Bar>();
    for (const bar of row.bars) {
      if (positiveDecimal(bar.closePrice) && nonnegativeDecimal(bar.volume))
        bars.set(bar.date, bar);
    }
    const { firstTradingDay } = row;
    if (
      commonOnly &&
      row.eligible &&
      firstTradingDay &&
      hasShortListingHistory(firstTradingDay, input.dates)
    ) {
      if (row.bars.some((bar) => bar.date < firstTradingDay)) unconfirmed++;
      else {
        shortHistory++;
        if (input.dates.some((date) => date >= firstTradingDay && !bars.has(date))) shortWithGaps++;
      }
      continue;
    }
    if (!row.eligible) unconfirmed++;
    const ordered = input.dates.map((date) => bars.get(date)).filter((bar) => bar !== undefined);
    if (input.dates.slice(0, 20).some((date) => !bars.has(date))) missing20++;
    if (ordered.length !== 120 || row.bars.length !== 120) {
      missing120++;
      const nextRequests = (recheck.length + 1) * requestsPerSymbol;
      if (
        commonOnly &&
        row.pagesComplete &&
        !row.rechecked &&
        input.requests + nextRequests <= 400 &&
        elapsedMs + nextRequests * 1000 <= 600000
      )
        recheck.push({ symbol: row.symbol, through: input.dates[0] });
      continue;
    }
    if (!row.eligible) continue;
    const { latest, base, liquid } = momentumInputs(ordered.reverse());
    if (liquid) ranked.push({ symbol: row.symbol, latest, base });
  }
  ranked.sort(compareMomentum);
  const estimate = (size: number, batch: number) =>
    Math.max(
      minimumMs(fixedRequests + size * requestsPerSymbol),
      fixedMs + Math.ceil(size / 10) * batch + Math.ceil((processing * size) / 100),
    );
  const slow = Math.max(...batchesMs);
  const projection = {
    minMs: estimate(population, Math.min(...batchesMs)),
    maxMs: estimate(population, slow),
    sample500Ms: estimate(500, slow),
  };
  if (!Number.isSafeInteger(projection.maxMs)) throw new Error('invalid projection');
  const missing: string[] = [];
  if (missing120) missing.push('history');
  if (unconfirmed) missing.push('eligibility');
  return {
    shortHistory,
    shortWithGaps,
    recheck,
    projection,
    missing,
    ranking: missing.length ? null : ranked.map((r) => r.symbol),
    missing120,
    missing20,
    unconfirmed,
  };
}
