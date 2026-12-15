import { validDate } from './toss-sessions.ts';
import { usMarkets } from './toss-stock.ts';
import { type GapRow, inspectTradingBars, validGapSample } from './trading-gaps.ts';
import { allocatePortfolio, type BuySignal, type PortfolioAccount } from './trading-portfolio.ts';
import {
  dailyFeatures,
  dailySignal,
  freezeTradingStrategies,
  momentumBounds,
} from './trading-strategy.ts';
import { isStockType } from './trading-universe.ts';

export type StudyRow = GapRow & {
  identityConfirmed: boolean;
  securityType: string;
  isCommonShare: boolean;
};
export function studyAccount(ids: string[], held: number): PortfolioAccount {
  const cash = 80000n - BigInt(held) * 10000n;
  return {
    cashKrw: 0n,
    cashUsdCents: cash,
    availableUsdCents: held === 4 ? 5000n : cash,
    krwPerUsdHundredths: 125000n,
    holdings: ids
      .slice(0, held)
      .map((listingId) => ({ listingId, currency: 'USD', value: 10000n })),
    reservations:
      held === 4
        ? [
            {
              listingId: ids[4],
              currency: 'USD',
              value: 10000n,
              fee: 5n,
              kind: 'order',
              id: 'reserved',
              deductedFromAvailable: true,
            },
          ]
        : [],
    triggeredConditions: [],
  };
}

function allocationChanges(before: Map<string, bigint>, after: Map<string, bigint>) {
  let added = 0;
  let resized = 0;
  for (const [id, value] of after) {
    if (!before.has(id)) added++;
    else if (before.get(id) !== value) resized++;
  }
  return { added, removed: before.size - after.size + added, resized };
}

function inspectStudyRow(dates: string[], row: StudyRow) {
  if (
    row.identityConfirmed !== true ||
    row.isCommonShare !== true ||
    !isStockType(row.securityType) ||
    row.market === 'US_ETC' ||
    (row.firstTradingDay !== undefined &&
      (!validDate(row.firstTradingDay) ||
        (row.firstTradingDay >= dates[119] && !dates.includes(row.firstTradingDay))))
  )
    return null;
  const before = inspectTradingBars(dates, row.first, row.firstTradingDay);
  if (row.retry && !before.missing.length) return null;
  if (!before.short && before.missing.length && !row.retry) return null;
  const observation = row.retry ?? row.first;
  const after = row.retry ? inspectTradingBars(dates, row.retry, row.firstTradingDay) : before;
  if (
    'error' in observation ||
    (!after.missing.length && !after.short && after.reason !== 'complete')
  )
    return null;
  return {
    short: !!after.short,
    gap: !after.short && after.missing.length > 0,
    recent: after.missing.some((date) => date >= dates[19]),
    bars: observation.bars,
  };
}

export function prepareTradingSample(
  {
    dates,
    markets,
    rows,
  }: {
    dates: string[];
    markets: string[];
    rows: StudyRow[];
  },
  inactive: ReadonlySet<string> = new Set(),
) {
  const inconclusive = { status: 'inconclusive' as const, total: rows.length, scenarios: [] };
  if (
    markets.length !== 4 ||
    ![...usMarkets].every((m) => markets.includes(m)) ||
    rows.length !== 100 ||
    new Set(rows.map((row) => row.market)).size !== 3 ||
    !validGapSample(dates, rows)
  )
    return inconclusive;
  const ids = rows.map((row) => [row.market, row.symbol].join(':'));
  const strategies = freezeTradingStrategies({
    from: dates[0],
    through: dates[0],
    decisionDates: [dates[0]],
    research: [],
    evaluation: 'return_improvement',
    universe: 'us_three_market_common_120',
  });
  const features = [];
  const unresolved: string[] = [];
  const groups: Record<string, { total: number; short: number; gaps: number }> = {};
  let short = 0;
  for (const [i, row] of rows.entries()) {
    if (inactive.has(row.symbol)) {
      if (row.identityConfirmed !== true) return inconclusive;
      groups[row.market] ??= { total: 0, short: 0, gaps: 0 };
      groups[row.market].total++;
      continue;
    }
    const check = inspectStudyRow(dates, row);
    if (!check) return inconclusive;
    for (const key of [row.market, check.recent ? 'recent20' : 'recent20Complete']) {
      groups[key] ??= { total: 0, short: 0, gaps: 0 };
      const group = groups[key];
      group.total++;
      if (check.short) group.short++;
      if (check.gap) group.gaps++;
    }
    if (check.short) short++;
    else if (check.gap) unresolved.push(ids[i]);
    else
      features.push(
        dailyFeatures(
          strategies[0],
          ids[i],
          check.bars.toSorted((a, b) => a.date.localeCompare(b.date)),
        ),
      );
  }
  const coverage = {
    total: rows.length,
    complete: features.length,
    short,
    gaps: unresolved.length,
    groups,
  };
  if (!features.length && unresolved.length) return { ...inconclusive, ...coverage };
  const scenarios = [];
  for (const strategy of strategies) {
    for (const policy of ['current', 'complete'] as const) {
      const uncertain = policy === 'current' ? [...unresolved] : [];
      const bounds = momentumBounds(features, uncertain.length);
      let rankHeld = 0;
      const signals: BuySignal[] = [];
      for (const row of features) {
        const signal = dailySignal(strategy, row, bounds);
        if (signal === 'MOMENTUM_UNCONFIRMED') {
          uncertain.push(row.listingId);
          rankHeld++;
        }
        if (typeof signal === 'number') signals.push({ listingId: row.listingId, score: signal });
      }
      if (uncertain.length) for (const signal of signals) signal.uncertainListingIds = uncertain;
      scenarios.push({
        strategy,
        policy,
        signals,
        rankHeld,
        noSignal: !signals.length && !uncertain.length,
      });
    }
  }
  return { status: 'ready' as const, coverage, ids, scenarios, features };
}

export function compareTradingSample(input: Parameters<typeof prepareTradingSample>[0]) {
  const prepared = prepareTradingSample(input);
  if (prepared.status !== 'ready') return prepared;
  const { ids, coverage } = prepared;
  const accounts = [0, 3, 4].map((held) => studyAccount(ids, held));
  const scenarios = [];
  const baseline: Map<string, bigint>[] = [];
  for (const { strategy, policy, signals, rankHeld, noSignal } of prepared.scenarios) {
    for (const [index, account] of accounts.entries()) {
      const held = account.holdings.length;
      const result = allocatePortfolio(account, signals, BigInt(strategy.feeBps));
      const amounts = new Map(result.allocations.map((a) => [a.listingId, a.amountUsdCents]));
      if (policy === 'current') baseline[index] = amounts;
      scenarios.push({
        policy,
        rule: strategy.rule,
        momentum: strategy.relativeMomentum,
        held,
        signals: signals.length,
        rankHeld,
        allocationHeld: result.excluded.filter((x) => x.reason === 'allocation_unconfirmed').length,
        noSignal,
        allocations: amounts.size,
        change: allocationChanges(baseline[index], amounts),
      });
    }
  }
  return { status: 'compared' as const, ...coverage, scenarios };
}
