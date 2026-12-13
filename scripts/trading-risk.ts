import { isDeepStrictEqual } from 'node:util';
import { validDate } from './toss-sessions.ts';
import { allocatePortfolio, type PortfolioAccount } from './trading-portfolio.ts';

export type RiskScope = {
  accountId: string;
  strategyVersion: string;
  initialKrw: bigint;
  annualVolatilityLimit?: number;
};
export type RiskReview = {
  accountId: string;
  strategyVersion: string;
  date: string;
  stage: 20 | 30;
  reset?: { basisKrwE4: string; drawdownPercent: number[]; lossKrwE4: string[] };
  userApproved: boolean;
  causeReviewed: boolean;
  validityReviewed: boolean;
  revalidated: boolean;
};
export type RiskDay = {
  review?: RiskReview;
  date: string;
  accountId: string;
  account: PortfolioAccount | null;
  flows:
    | readonly { kind: 'cash' | 'securities'; beforeKrwE4: bigint; amountKrwE4: bigint }[]
    | null;
};

const levels = [10, 20, 30];

function lossLimitKrwE4(initialKrw: bigint, percent: number) {
  return (initialKrw * 10000n * BigInt(percent)) / 100n;
}

function ratio(numerator: bigint, denominator: bigint) {
  let a = numerator;
  let b = denominator;
  while (b) [a, b] = [b, a % b];
  return { numerator: numerator / a, denominator: denominator / a };
}

type Entry = {
  intraday?: { equityKrwE4: string; flowCount: number; review?: RiskReview }[];
  review?: RiskReview;
  date: string;
  equityKrwE4: string;
  flows: { kind: 'cash' | 'securities'; beforeKrwE4: string; amountKrwE4: string }[];
};
export type RiskJournal = {
  accountId: string;
  strategyVersion: string;
  initialKrw: string;
  entries: Entry[];
  pendingDate: string | null;
};

export type RiskReduction = {
  accountId: string;
  strategyVersion: string;
  date: string;
  preapproved: boolean;
  riskReducing: boolean;
  unaffected: boolean;
  orders: boolean;
  fills: boolean;
  holdings: boolean;
  price: boolean;
};

function amount(value: string) {
  if (typeof value !== 'string' || !/^-?(0|[1-9]\d*)$/.test(value))
    throw new RangeError('Invalid recorded amount');
  return BigInt(value);
}

type Ratio = ReturnType<typeof ratio>;
function losses(
  peak: { index: Ratio; pnl: bigint; unrecoveredSince: string | null },
  index: Ratio,
  pnl: bigint,
  date: string,
) {
  const current = index.numerator * peak.index.denominator;
  const high = peak.index.numerator * index.denominator;
  if (current >= high) {
    peak.index = index;
    peak.unrecoveredSince = null;
  } else {
    peak.unrecoveredSince ??= date;
  }
  if (pnl > peak.pnl) peak.pnl = pnl;
  return {
    drawdown: current >= high ? ratio(0n, 1n) : ratio(high - current, high),
    lossKrwE4: peak.pnl - pnl,
    unrecoveredSince: peak.unrecoveredSince,
  };
}

function volatilityWarning(returns: number[], limit?: number) {
  if (limit === undefined || !Number.isFinite(limit) || limit < 0 || returns.length < 60)
    return null;
  const sample = returns.slice(-60);
  const mean = sample.reduce((sum, value) => sum + value, 0) / 60;
  const variance = sample.reduce((sum, value) => sum + (value - mean) ** 2, 0) / 59;
  return Number.isFinite(variance) ? Math.sqrt(variance * 252) > limit : null;
}

function appendDays(scope: RiskScope, days: readonly RiskDay[], prior?: RiskJournal) {
  const { accountId, strategyVersion, initialKrw } = scope;
  if (
    !accountId.trim() ||
    !strategyVersion.trim() ||
    initialKrw <= 0n ||
    (prior !== undefined &&
      (prior.accountId !== accountId ||
        prior.strategyVersion !== strategyVersion ||
        prior.initialKrw !== String(initialKrw)))
  )
    throw new RangeError('Invalid risk scope');
  const entries = prior ? structuredClone(prior.entries) : [];
  let pendingDate = prior?.pendingDate ?? null;
  let blockedReason: string | null = days.length ? null : 'no_current_snapshot';
  for (const day of days) {
    if (
      !validDate(day.date) ||
      day.date <= (entries.at(-1)?.date ?? '') ||
      (pendingDate !== null && day.date !== pendingDate)
    )
      throw new RangeError('Unexpected risk date');
    if (day.accountId !== accountId) throw new RangeError('Wrong account');
    pendingDate = day.date;
    if (!day.account || !day.flows) {
      blockedReason = 'missing_evidence';
      break;
    }
    const { equityKrwE4, blockedReason: reason } = allocatePortfolio(day.account, [], 0n);
    if (reason) {
      blockedReason = reason;
      break;
    }
    pendingDate = null;
    entries.push({
      date: day.date,
      review: structuredClone(day.review),
      equityKrwE4: String(equityKrwE4),
      flows: day.flows.map((flow) => ({
        kind: flow.kind,
        beforeKrwE4: String(flow.beforeKrwE4),
        amountKrwE4: String(flow.amountKrwE4),
      })),
    });
  }
  const journal = {
    accountId,
    strategyVersion,
    initialKrw: String(initialKrw),
    entries,
    pendingDate,
  };
  return { journal, blockedReason };
}

export function riskReset(scope: RiskScope, basisKrwE4: string) {
  return {
    basisKrwE4,
    drawdownPercent: [...levels],
    lossKrwE4: levels.map((level) => String(lossLimitKrwE4(scope.initialKrw, level))),
  };
}

function decideReview(
  scope: RiskScope,
  day: Entry,
  stage: number,
  measured: number,
  funded: boolean,
) {
  const review = day.review;
  if (!review) return null;
  if (
    review.stage !== stage ||
    review.date !== day.date ||
    review.userApproved !== true ||
    review.accountId !== scope.accountId ||
    review.strategyVersion !== scope.strategyVersion
  )
    return 'denied';
  if (stage === 20) {
    if (review.causeReviewed !== true || review.validityReviewed !== true) return 'denied';
  } else if (stage !== 30 || review.revalidated !== true) return 'denied';
  if (measured < 20) return review.reset ? 'denied' : 'resumed';
  if (!funded || review.revalidated !== true) return 'denied';
  return isDeepStrictEqual(review.reset, riskReset(scope, day.equityKrwE4)) ? 'reset' : 'denied';
}

/**
 * Replay a trusted synthetic journal, then evaluate each supplied trading day in order.
 * The caller provides a reconciled close and each external transfer at its own valuation
 * (signed amount and pre-transfer account equity in 1/10000 KRW), or null for missing data.
 * Persist the returned journal before using a decision. An absent journal starts a new run.
 * Sale evidence covers one proposed reduction only. Other order restrictions still apply.
 */
export function simulateTradingRisk(
  scope: RiskScope,
  days: readonly RiskDay[],
  prior?: RiskJournal,
  sale?: RiskReduction,
) {
  const { journal, blockedReason } = appendDays(scope, days, prior);
  const history = [];
  const thresholdEvents: { date: string; stage: number }[] = [];
  const returns: number[] = [];
  let lastDate = '';
  let currentStage = 0;
  let stage = 0;
  let wealthIndex = ratio(1n, 1n);
  let pnlKrwE4 = 0n;
  let previous = scope.initialKrw * 10000n;
  const lifetimePeak = { index: wealthIndex, pnl: 0n, unrecoveredSince: null };
  let riskPeak = { ...lifetimePeak };
  let lifetime = losses(lifetimePeak, wealthIndex, pnlKrwE4, '');
  let active = lifetime;
  for (const day of journal.entries) {
    if (!validDate(day.date) || day.date <= lastDate) throw new RangeError('Invalid risk date');
    lastDate = day.date;
    const opening = wealthIndex;
    function mark(value: bigint) {
      if (previous === 0n && value === 0n) return;
      if (value < 0n || previous <= 0n) throw new RangeError('Invalid risk valuation');
      wealthIndex = ratio(wealthIndex.numerator * value, wealthIndex.denominator * previous);
      pnlKrwE4 += value - previous;
      previous = value;
      lifetime = losses(lifetimePeak, wealthIndex, pnlKrwE4, day.date);
      active = losses(riskPeak, wealthIndex, pnlKrwE4, day.date);
      const { lossKrwE4, drawdown } = active;
      const priorStage = currentStage;
      currentStage = 0;
      for (const level of levels) {
        if (
          lossKrwE4 >= lossLimitKrwE4(scope.initialKrw, level) ||
          drawdown.numerator * 100n >= drawdown.denominator * BigInt(level)
        )
          currentStage = level;
      }
      if (currentStage > priorStage) thresholdEvents.push({ date: day.date, stage: currentStage });
      stage = stage >= 20 ? Math.max(stage, currentStage) : currentStage;
    }
    let applied = 0;
    for (const markAt of [...(day.intraday ?? []), { ...day, flowCount: day.flows.length }]) {
      if (
        !Number.isInteger(markAt.flowCount) ||
        markAt.flowCount < applied ||
        markAt.flowCount > day.flows.length
      )
        throw new RangeError('Invalid intraday transfers');
      for (const flow of day.flows.slice(applied, markAt.flowCount)) {
        if (flow.kind !== 'cash' && flow.kind !== 'securities')
          throw new RangeError('Unknown transfer');
        mark(amount(flow.beforeKrwE4));
        previous += amount(flow.amountKrwE4);
      }
      applied = markAt.flowCount;
      mark(amount(markAt.equityKrwE4));
      const { lossKrwE4, drawdown } = active;
      const reviewResult = decideReview(
        scope,
        { ...day, equityKrwE4: markAt.equityKrwE4, review: markAt.review },
        stage,
        currentStage,
        wealthIndex.numerator > 0n && previous > 0n,
      );
      if (reviewResult === 'resumed') stage = currentStage;
      if (reviewResult === 'reset') {
        stage = 0;
        riskPeak = { index: wealthIndex, pnl: pnlKrwE4, unrecoveredSince: null };
        active = losses(riskPeak, wealthIndex, pnlKrwE4, day.date);
      }
      history.push({
        review: markAt.review,
        date: day.date,
        stage,
        currentStage,
        lossKrwE4,
        drawdown,
        pnlKrwE4,
        reviewResult,
        lifetime,
      });
      if (reviewResult === 'reset') currentStage = 0;
    }
    const daily =
      opening.numerator === 0n
        ? null
        : ratio(
            wealthIndex.numerator * opening.denominator,
            wealthIndex.denominator * opening.numerator,
          );
    returns.push(
      daily && previous > 0n
        ? Number(daily.numerator - daily.denominator) / Number(daily.denominator)
        : Number.NaN,
    );
  }
  const canReduceRisk =
    sale !== undefined &&
    sale.accountId === scope.accountId &&
    sale.strategyVersion === scope.strategyVersion &&
    sale.date === days.at(-1)?.date &&
    days.length > 0 &&
    sale.date === (journal.pendingDate ?? lastDate) &&
    sale.preapproved === true &&
    sale.riskReducing === true &&
    sale.unaffected === true &&
    sale.orders === true &&
    sale.fills === true &&
    sale.holdings === true &&
    sale.price === true;
  return {
    volatilityWarning: blockedReason
      ? null
      : volatilityWarning(returns, scope.annualVolatilityLimit),
    stage,
    currentStage,
    thresholdEvents,
    history,
    journal,
    ...active,
    lifetime,
    pnlKrwE4,
    wealthIndex,
    blockedReason,
    canBuy: !blockedReason && stage < 20,
    canSell: !blockedReason && stage < 30,
    canReduceRisk,
  };
}
