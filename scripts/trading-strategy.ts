import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { usDate, validDate } from './toss-sessions.ts';
import { isinPattern, usMarkets } from './toss-stock.ts';
import {
  laterThan,
  nonblankText,
  nonnegativeDecimal,
  positiveDecimal,
  symbolPattern,
  validTime,
} from './toss-values.ts';
import type { BuySignal } from './trading-portfolio.ts';
import { insideOrderWindow, type TradingReplayFrame } from './trading-replay.ts';
import { hasShortListingHistory, isStockType } from './trading-universe.ts';

type ResearchPeriod = Readonly<{ experimentId: string; from: string; through: string }>;
export type TradingStrategyPlan = {
  study?: Readonly<{ policy: 'retain_uncertainty' | 'complete_only'; scope: 'sample' | 'full' }>;
  universe?:
    | 'us_three_market_common_120'
    | 'us_common_120'
    | 'point_in_time_us_common_and_equity_etf_120';
  from: string;
  through: string;
  decisionDates: readonly string[];
  evaluation: 'return_improvement' | 'risk_reduction';
  research: readonly ResearchPeriod[];
  trendDays?: number;
  breakoutDays?: number;
  exitDays?: number;
  momentumDays?: number;
  minimumTurnoverUsd?: number;
  maxSpreadBps?: number;
  maxPriceMoveBps?: number;
  maxAgeSeconds?: number;
  feeBps?: number;
};

function nextQuarterEnd(date: string) {
  const [year, month] = date.split('-').map(Number);
  const endMonth = Math.ceil(month / 3) * 3;
  const end = new Date(Date.UTC(year, endMonth, 0)).toISOString().slice(0, 10);
  if (date < end) return end;
  return new Date(Date.UTC(year, endMonth + 3, 0)).toISOString().slice(0, 10);
}

const defaultMomentumDays = 60;
const defaultMinimumTurnoverUsd = 1000000;

export function isCommonShareUniverse(universe: TradingStrategyPlan['universe']) {
  return universe === 'us_common_120' || universe === 'us_three_market_common_120';
}

export function freezeTradingStrategies(plan: TradingStrategyPlan) {
  const {
    from,
    through,
    evaluation,
    trendDays = 60,
    breakoutDays = 55,
    exitDays = 10,
    momentumDays = defaultMomentumDays,
    minimumTurnoverUsd = defaultMinimumTurnoverUsd,
    maxSpreadBps = 30,
    maxPriceMoveBps = 300,
    maxAgeSeconds = 30,
    feeBps = 5,
  } = plan;
  const decisionDates = Object.freeze([...plan.decisionDates]);
  const research = Object.freeze(
    plan.research.map(({ experimentId, from, through }) =>
      Object.freeze({ experimentId, from, through }),
    ),
  );
  if (
    (plan.universe !== undefined &&
      !isCommonShareUniverse(plan.universe) &&
      plan.universe !== 'point_in_time_us_common_and_equity_etf_120') ||
    !validDate(from) ||
    !validDate(through) ||
    from > through ||
    !['return_improvement', 'risk_reduction'].includes(evaluation) ||
    decisionDates.at(-1) !== through ||
    decisionDates.some(
      (date, i) =>
        !validDate(date) || date < from || (i > 0 && date !== nextQuarterEnd(decisionDates[i - 1])),
    )
  )
    throw new RangeError('Invalid validation schedule');
  const experiments = new Set<string>();
  for (const period of research) {
    if (
      !nonblankText(period.experimentId) ||
      experiments.has(period.experimentId) ||
      !validDate(period.from) ||
      !validDate(period.through) ||
      period.from > period.through ||
      (period.from <= through && period.through >= from)
    )
      throw new RangeError('Invalid or reused research period');
    experiments.add(period.experimentId);
  }
  if (
    trendDays < 3 ||
    [trendDays, breakoutDays, exitDays, momentumDays].some(
      (n) => !Number.isInteger(n) || n < 1 || n >= 120,
    ) ||
    [maxSpreadBps, maxPriceMoveBps, feeBps].some(
      (n) => !Number.isInteger(n) || n < 0 || n > 10000,
    ) ||
    !Number.isSafeInteger(maxAgeSeconds) ||
    maxAgeSeconds < 0 ||
    !Number.isSafeInteger(minimumTurnoverUsd) ||
    minimumTurnoverUsd < 0
  )
    throw new RangeError('Invalid strategy parameters');
  const { study } = plan;
  if (
    study !== undefined &&
    (plan.universe !== 'us_three_market_common_120' ||
      evaluation !== 'return_improvement' ||
      !['retain_uncertainty', 'complete_only'].includes(study.policy) ||
      !['sample', 'full'].includes(study.scope))
  )
    throw new RangeError('Invalid comparison plan');
  const common = {
    ...(study && { study: Object.freeze({ policy: study.policy, scope: study.scope }) }),
    revision: 1,
    universe: plan.universe ?? 'point_in_time_us_common_and_equity_etf_120',
    allocation: 'portfolio_5_target16_cap20_cash20',
    priority: 'trigger_return_bps_desc_listing_id_asc',
    exit: 'below_prior_min_close',
    liquidity: 'mean_close_times_volume_20_usd',
    momentum: 'top_half_including_ties',
    execution: 'next_regular_15_to_20_minutes',
    benchmark: 'SP500_ETF_USD',
    slippageBps: 10,
    stressSlippageBps: 30,
    from,
    through,
    decisionDates,
    evaluation,
    research,
    trendDays,
    breakoutDays,
    exitDays,
    momentumDays,
    minimumTurnoverUsd,
    maxSpreadBps,
    maxPriceMoveBps,
    maxAgeSeconds,
    feeBps,
  } as const;
  return Object.freeze(
    (['pullback', 'breakout'] as const).flatMap((rule) =>
      [false, true].map((relativeMomentum) => {
        const rules = { ...common, rule, relativeMomentum };
        const version = createHash('sha256').update(JSON.stringify(rules)).digest('hex');
        return Object.freeze({ ...rules, version });
      }),
    ),
  );
}

export type TradingStrategy = ReturnType<typeof freezeTradingStrategies>[number];

type Listing = TradingReplayFrame['listings'][number];

function listingIdOf({ market, symbol, isinCode }: Listing) {
  return [market, symbol, isinCode].filter(Boolean).join(':');
}

const scale = 10n ** 30n;
function scaled(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(30, '0'));
}

export function momentumInputs(
  bars: readonly { closePrice: string; volume: string }[],
  {
    momentumDays = defaultMomentumDays,
    minimumTurnoverUsd = defaultMinimumTurnoverUsd,
  }: Pick<TradingStrategyPlan, 'momentumDays' | 'minimumTurnoverUsd'> = {},
) {
  const closes = bars.map((bar) => scaled(bar.closePrice));
  const latest = closes[closes.length - 1];
  const base = closes[closes.length - 1 - momentumDays];
  const turnover = turnover20(bars);
  const liquid = turnover >= BigInt(minimumTurnoverUsd) * 20n * scale * scale;
  return { closes, latest, base, liquid };
}

export function turnover20(bars: readonly { closePrice: string; volume: string }[]) {
  let turnover = 0n;
  for (const bar of bars.slice(-20)) turnover += scaled(bar.closePrice) * scaled(bar.volume);
  return turnover;
}

type Momentum = { latest: bigint; base: bigint };
export function compareMomentum(a: Momentum, b: Momentum) {
  const difference = b.latest * a.base - a.latest * b.base;
  return difference > 0n ? 1 : difference < 0n ? -1 : 0;
}

export function dailyFeatures(
  strategy: TradingStrategy,
  listingId: string,
  bars: Parameters<typeof momentumInputs>[0],
) {
  const { closes, latest, base, liquid } = momentumInputs(bars, strategy);
  const previous = closes[closes.length - 2];
  const floor = closes.slice(-strategy.exitDays - 1, -1).reduce((a, b) => (a < b ? a : b));
  const high = closes.slice(-strategy.breakoutDays - 1, -1).reduce((a, b) => (a > b ? a : b));
  const trendStart = closes[closes.length - 1 - strategy.trendDays];
  const pullback =
    previous > trendStart && previous < closes[closes.length - 3] && latest > previous;
  return {
    listingId,
    latest,
    base,
    liquid,
    exit: latest < floor,
    pullback,
    previous,
    high,
  };
}

type Decision = {
  listingId: string;
  signal: 'entry' | 'exit' | 'none' | 'excluded' | 'unavailable';
  reason: string;
  signalDate?: string;
  referenceClose?: string;
  hold?: string | null;
};

function executionHold(
  strategy: TradingStrategy,
  frame: TradingReplayFrame,
  execution: Listing['execution'],
  close: bigint,
) {
  if (!execution || !frame.session) return 'EXECUTION_UNCONFIRMED';
  const { price, quote, conditions, session } = execution;
  const { asOf } = frame;
  if (
    session.startTime !== frame.session.startTime ||
    session.endTime !== frame.session.endTime ||
    !insideOrderWindow(asOf, session) ||
    !validTime(conditions.orderableUntil) ||
    !laterThan(conditions.orderableUntil, asOf) ||
    !conditions.buy ||
    !conditions.sell ||
    !validTime(conditions.availableAt) ||
    laterThan(conditions.availableAt, asOf) ||
    !positiveDecimal(price.price) ||
    !positiveDecimal(quote.bid) ||
    !positiveDecimal(quote.ask)
  )
    return 'EXECUTION_UNCONFIRMED';
  for (const observation of [price, quote]) {
    if (
      observation.currency !== 'USD' ||
      observation.session !== 'regular' ||
      !validTime(observation.sourceTime) ||
      !validTime(observation.availableAt) ||
      laterThan(observation.availableAt, asOf) ||
      laterThan(observation.sourceTime, observation.availableAt) ||
      laterThan(session.startTime, observation.sourceTime)
    )
      return 'EXECUTION_UNCONFIRMED';
    if (laterThan(asOf, observation.sourceTime, strategy.maxAgeSeconds)) return 'STALE_MARKET';
  }
  if (exceedsPriceMove(price.price, close, strategy.maxPriceMoveBps)) return 'PRICE_MOVE';
  const bid = scaled(quote.bid);
  const spread = scaled(quote.ask) - bid;
  if (spread < 0n) return 'EXECUTION_UNCONFIRMED';
  if (spread * 10000n > bid * BigInt(strategy.maxSpreadBps)) return 'SPREAD';
  return null;
}

function historyIssue(
  frame: TradingReplayFrame,
  { eligibility, bars, market, isinCode, symbol, securityType, firstTradingDay }: Listing,
  commonOnly: boolean,
) {
  if (commonOnly) {
    if (securityType === 'ETF' || securityType === 'FOREIGN_ETF') return 'OUTSIDE_COMMON_UNIVERSE';
    if (eligibility.reason === 'INELIGIBLE_TYPE') return eligibility.reason;
    if (!isStockType(securityType)) return 'TYPE_UNCONFIRMED';
    if (frame.completedDates?.length !== 120) return 'CALENDAR_UNCONFIRMED';
    if (
      firstTradingDay &&
      (firstTradingDay === frame.date ||
        hasShortListingHistory(firstTradingDay, frame.completedDates))
    ) {
      if (bars.some((bar) => bar.date < firstTradingDay)) return 'HISTORY_UNCONFIRMED';
      return 'SHORT_LISTING_HISTORY';
    }
    if (bars.some((bar, i) => bar.date !== frame.completedDates[i])) return 'HISTORY_UNCONFIRMED';
  }
  if (!eligibility.eligible) return eligibility.reason;
  if (
    !usMarkets.has(market) ||
    !symbolPattern.test(symbol) ||
    (isinCode !== null && !isinPattern.test(isinCode))
  )
    return 'IDENTITY_UNCONFIRMED';
  if (
    eligibility.reason !== 'SUFFICIENT_HISTORY' ||
    bars.length !== 120 ||
    bars.some(
      (bar, i) =>
        !validDate(bar.date) ||
        bar.date >= frame.date ||
        (i > 0 && bar.date <= bars[i - 1].date) ||
        !validTime(bar.timestamp) ||
        usDate.format(new Date(bar.timestamp)) !== bar.date ||
        !validTime(bar.availableAt) ||
        laterThan(bar.availableAt, frame.asOf) ||
        laterThan(bar.timestamp, bar.availableAt) ||
        bar.completion === 'incomplete' ||
        Object.is(bar.inProgress, true) ||
        bar.currency !== 'USD' ||
        !positiveDecimal(bar.closePrice) ||
        !nonnegativeDecimal(bar.volume),
    )
  )
    return 'HISTORY_UNCONFIRMED';
  return null;
}

export function evaluateTradingStrategy(
  saved: TradingStrategy,
  frame: TradingReplayFrame,
  basis?: 'next_open',
) {
  const strategy = freezeTradingStrategies(saved).find((item) => item.version === saved.version);
  if (!strategy || !isDeepStrictEqual(strategy, saved))
    throw new RangeError('Invalid strategy version');
  if (basis && !strategy.study) throw new RangeError('Exploration requires a comparison strategy');
  return evaluate(strategy, frame, prepare(strategy, frame, basis));
}

function prepare(strategy: TradingStrategy, frame: TradingReplayFrame, basis?: 'next_open') {
  const reasons = new Set(frame.reasons);
  if (basis) reasons.add('NEXT_OPEN_APPROXIMATION');
  if (frame.date < strategy.from || frame.date > strategy.through)
    reasons.add('OUTSIDE_VALIDATION');
  if (
    (strategy.study &&
      frame.completedDates.some((date) =>
        strategy.research.some((p) => date >= p.from && date <= p.through),
      )) ||
    frame.listings.some(({ bars }) =>
      bars.some(({ date }) =>
        strategy.research.some((period) => date >= period.from && date <= period.through),
      ),
    )
  )
    reasons.add('RESEARCH_BAR_REUSED');
  const symbols = frame.listings.map((row) => row.symbol.toUpperCase());
  const invalid =
    (frame.universe !== 'point_in_time' &&
      !(strategy.study && frame.universe === 'current_only')) ||
    frame.coverage === 'missing' ||
    !validTime(frame.asOf) ||
    usDate.format(new Date(frame.asOf)) !== frame.date ||
    new Set(symbols).size !== symbols.length;
  if (invalid) reasons.add('FRAME_UNCONFIRMED');
  const decisions: Decision[] = [];
  const rows = [];
  const threeMarkets = strategy.universe === 'us_three_market_common_120';
  const commonOnly = isCommonShareUniverse(strategy.universe);
  let missingPeers = 0;
  let gaps = 0;
  for (const listing of frame.listings) {
    let issue = invalid ? 'FRAME_UNCONFIRMED' : historyIssue(frame, listing, commonOnly);
    const outside = threeMarkets && listing.market === 'US_ETC';
    if (
      strategy.study &&
      listing.pageFailure &&
      !outside &&
      isStockType(listing.securityType) &&
      issue !== 'INELIGIBLE_TYPE'
    )
      issue = 'CANDLE_PAGE_ERROR';

    if (outside && !invalid && issue && issue !== 'OUTSIDE_COMMON_UNIVERSE')
      issue = 'OUTSIDE_BUY_MARKETS';
    if (issue) {
      const gap =
        strategy.study &&
        listing.repeatedGap &&
        ['RECENT_BAR_MISSING', 'INSUFFICIENT_HISTORY'].includes(issue);
      if (gap) gaps++;
      const excluded =
        (gap && strategy.study?.policy === 'complete_only') ||
        [
          'INELIGIBLE_TYPE',
          'OUTSIDE_BUY_MARKETS',
          'INELIGIBLE_ETF',
          'OUTSIDE_COMMON_UNIVERSE',
          'SHORT_LISTING_HISTORY',
        ].includes(issue);
      if (!excluded) {
        missingPeers++;
        if (!gap) reasons.add(issue);
      }
      decisions.push({
        listingId: listingIdOf(listing),
        signal: excluded ? 'excluded' : 'unavailable',
        reason: issue,
      });
      continue;
    }
    const row = dailyFeatures(strategy, listingIdOf(listing), listing.bars);
    if (outside && !row.exit) {
      decisions.push({
        listingId: row.listingId,
        signal: 'excluded',
        reason: 'OUTSIDE_BUY_MARKETS',
      });
      continue;
    }
    const hold =
      basis && listing.dailyOpen
        ? null
        : executionHold(strategy, frame, listing.execution, row.latest);
    if (hold === 'EXECUTION_UNCONFIRMED') reasons.add(hold);
    rows.push({ ...row, listing, hold, outside });
  }
  const excludedOnly =
    commonOnly &&
    missingPeers === (strategy.study?.policy === 'retain_uncertainty' ? gaps : 0) &&
    (gaps > 0 ||
      decisions.some(
        (d) =>
          d.reason === 'OUTSIDE_BUY_MARKETS' ||
          d.reason === 'OUTSIDE_COMMON_UNIVERSE' ||
          d.reason === 'SHORT_LISTING_HISTORY',
      )) &&
    reasons.has('LISTING_ELIGIBILITY_UNCONFIRMED');
  if (excludedOnly) reasons.delete('LISTING_ELIGIBILITY_UNCONFIRMED');
  const { bestCase, worstCase } = momentumBounds(rows, missingPeers);
  return { rows, bestCase, worstCase, decisions, reasons, excludedOnly };
}

type DailyRow = ReturnType<typeof dailyFeatures>;
export function momentumBounds(
  rows: readonly (DailyRow & { outside?: boolean })[],
  missingPeers: number,
) {
  const ranked = rows.filter((row) => !row.outside && row.liquid).sort(compareMomentum);
  const slots = Math.ceil((ranked.length + missingPeers) / 2);
  const bestCase = ranked[slots - 1];
  const worstCase = ranked[slots - missingPeers - 1];
  return { bestCase, worstCase };
}

export function dailySignal(
  strategy: TradingStrategy,
  row: DailyRow,
  { bestCase, worstCase }: ReturnType<typeof momentumBounds>,
) {
  const { latest, base, high, previous, pullback, liquid, exit } = row;
  const breakout = strategy.rule === 'breakout';
  if (exit) return 'close_below_range';
  if (!(breakout ? latest > high : pullback)) return 'no_trigger';
  if (!liquid) return 'liquidity';
  if (strategy.relativeMomentum) {
    if (bestCase && latest * bestCase.base < bestCase.latest * base) return 'relative_momentum';
    if (!worstCase || latest * worstCase.base < worstCase.latest * base)
      return 'MOMENTUM_UNCONFIRMED';
  }
  const trigger = breakout ? high : previous;
  return Number(((latest - trigger) * 10000n) / trigger);
}

function evaluate(
  strategy: TradingStrategy,
  frame: TradingReplayFrame,
  prepared: ReturnType<typeof prepare>,
) {
  const { rows, bestCase, worstCase, reasons } = prepared;
  const decisions = [...prepared.decisions];
  const buySignals: BuySignal[] = [];
  const sellListingIds: string[] = [];
  for (const row of rows) {
    const { listing, listingId, hold } = row;
    const bar = listing.bars[listing.bars.length - 1];
    const source = { listingId, signalDate: bar.date, referenceClose: bar.closePrice };
    const reason = dailySignal(strategy, row, { bestCase, worstCase });
    if (typeof reason === 'number') {
      decisions.push({ ...source, signal: 'entry', reason: strategy.rule, hold });
      if (!hold) buySignals.push({ listingId, score: reason });
    } else if (reason === 'close_below_range') {
      decisions.push({ ...source, signal: 'exit', reason, hold });
      if (!hold) sellListingIds.push(listingId);
    } else {
      decisions.push({
        ...source,
        signal: reason === 'MOMENTUM_UNCONFIRMED' ? 'unavailable' : 'none',
        reason,
      });
    }
  }
  const uncertainListingIds = decisions
    .filter((d) => d.signal === 'unavailable')
    .map((d) => d.listingId)
    .sort();
  if (uncertainListingIds.length)
    for (const signal of buySignals) signal.uncertainListingIds = uncertainListingIds;
  decisions.sort((a, b) => (a.listingId < b.listingId ? -1 : a.listingId > b.listingId ? 1 : 0));
  sellListingIds.sort();
  buySignals.sort((a, b) => b.score - a.score || (a.listingId < b.listingId ? -1 : 1));
  return {
    strategy,
    date: frame.date,
    asOf: frame.asOf,
    decisions,
    buySignals,
    sellListingIds,
    independent:
      strategy.study?.scope !== 'sample' &&
      (frame.coverage === 'independent' || prepared.excludedOnly) &&
      reasons.size === 0,
    reasons: [...reasons].sort(),
  };
}

export function compareTradingStrategies(plan: TradingStrategyPlan, frame: TradingReplayFrame) {
  const strategies = freezeTradingStrategies(plan);
  const prepared = prepare(strategies[0], frame);
  return strategies.map((strategy) => evaluate(strategy, frame, prepared));
}

export type TradingStrategyResult = ReturnType<typeof evaluateTradingStrategy>;

export function exceedsPriceMove(price: string, close: bigint, maxBps: number) {
  const move = scaled(price) - close;
  return (move < 0n ? -move : move) * 10000n > close * BigInt(maxBps);
}
