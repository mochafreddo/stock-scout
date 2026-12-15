import { validDate } from './toss-sessions.ts';
import { usMarkets } from './toss-stock.ts';
import { nonnegativeDecimal, positiveDecimal, symbolPattern } from './toss-values.ts';
import { hasShortListingHistory } from './trading-universe.ts';

type Observation =
  | { error: 'query' | 'page' | 'invalid' }
  | { bars: { date: string; closePrice: string; volume: string }[] };
export type GapRow = {
  symbol: string;
  market: string;
  firstTradingDay?: string;
  listDateKst?: string;
  retry?: Observation;
  first: Observation;
};
export function inspectTradingBars(
  dates: readonly string[],
  observation: Observation,
  firstTradingDay?: string,
): { reason: string; missing: readonly string[]; earliest?: string; short?: boolean } {
  if ('error' in observation) return { reason: observation.error, missing: [] };
  const present = new Set(observation.bars.map((bar) => bar.date));
  if (
    present.size !== observation.bars.length ||
    observation.bars.some(
      (bar) =>
        !dates.includes(bar.date) ||
        !positiveDecimal(bar.closePrice) ||
        !nonnegativeDecimal(bar.volume),
    )
  )
    return { reason: 'invalid', missing: [] };
  if (firstTradingDay && observation.bars.some((bar) => bar.date < firstTradingDay))
    return { reason: 'conflict', missing: [] };
  const short = !!firstTradingDay && hasShortListingHistory(firstTradingDay, dates);
  if (short) dates = dates.slice(0, dates.indexOf(firstTradingDay) + 1);
  if (!present.size) return { reason: 'empty', missing: dates, short };
  const missing = dates.filter((date) => !present.has(date));
  const newest = dates.findIndex((date) => present.has(date));
  const oldest = dates.findLastIndex((date) => present.has(date));
  const positions = [];
  if (newest > 0) positions.push('latest');
  if (oldest < dates.length - 1) positions.push('start');
  if (dates.slice(newest, oldest).some((date) => !present.has(date))) positions.push('internal');
  return {
    reason:
      positions.length > 1 ? 'mixed' : (positions[0] ?? (short ? 'shortHistory' : 'complete')),
    missing,
    earliest: dates[oldest],
    short,
  };
}
function compareRetry(before: readonly string[], after: ReturnType<typeof inspectTradingBars>) {
  if (!before.length) throw new Error('No observed gap to retry');
  if (!after.missing.length)
    return after.reason === 'complete' || after.reason === 'shortHistory'
      ? 'recovered'
      : after.reason;
  const filled = before.some((date) => !after.missing.includes(date));
  const lost = after.missing.some((date) => !before.includes(date));
  if (lost) return filled ? 'changed' : 'worse';
  return filled ? 'improved' : 'unchanged';
}
export function validGapSample(dates: readonly string[], rows: readonly GapRow[]) {
  return !(
    dates.length !== 120 ||
    dates.some((d, i) => !validDate(d) || (i > 0 && d >= dates[i - 1])) ||
    rows.length > 100 ||
    new Set(rows.map((row) => row.symbol.toUpperCase())).size !== rows.length ||
    rows.some((row) => !usMarkets.has(row.market) || !symbolPattern.test(row.symbol))
  );
}
export function diagnoseTradingGaps(dates: readonly string[], rows: readonly GapRow[]) {
  if (!validGapSample(dates, rows)) throw new Error('Invalid sample');
  const markets: Record<
    string,
    {
      shortWithGaps: number;
      total: number;
      startNearListDate: number;
      recent20: number;
      latestMissing: number;
      listedBeforeWindow: number;
      retry: Record<string, number>;
      first: Record<string, number>;
    }
  > = {};
  for (const row of rows) {
    markets[row.market] ??= {
      startNearListDate: 0,
      shortWithGaps: 0,
      total: 0,
      recent20: 0,
      latestMissing: 0,
      listedBeforeWindow: 0,
      first: {},
      retry: {},
    };
    const group = markets[row.market];
    group.total++;
    const { reason, missing, earliest, short } = inspectTradingBars(
      dates,
      row.first,
      row.firstTradingDay,
    );
    if (missing.length && short) group.shortWithGaps++;
    if (reason === 'start' && earliest && validDate(row.listDateKst)) {
      const days = (Date.parse(row.listDateKst) - Date.parse(earliest)) / 86400000;
      if (days === 0 || days === 1) group.startNearListDate++;
    }
    if (row.retry) {
      const outcome = compareRetry(
        missing,
        inspectTradingBars(dates, row.retry, row.firstTradingDay),
      );
      group.retry[outcome] = (group.retry[outcome] ?? 0) + 1;
    }
    group.first[reason] = (group.first[reason] ?? 0) + 1;
    if (missing.includes(dates[0])) group.latestMissing++;
    if (missing.length && validDate(row.listDateKst) && row.listDateKst < dates[119])
      group.listedBeforeWindow++;
    if (missing.some((day) => day >= dates[19])) group.recent20++;
  }
  return markets;
}
