import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  adjudicateTradingStrategy,
  createTradingAdjudication,
  registerTradingCandidate,
} from './trading-adjudication.ts';
import {
  MissingBacktestPrice,
  runTradingBacktest,
  type TradingBacktestInput,
} from './trading-backtest.ts';
import {
  createTradingForward,
  runTradingForwardDay,
  type TradingForwardInput,
} from './trading-forward.ts';
import { readTradingReport } from './trading-report.ts';
import { freezeTradingStrategies, type TradingStrategyPlan } from './trading-strategy.ts';
import {
  additionalBuys,
  backtestBook,
  forwardBook,
  studyPerformance,
} from './trading-study-performance.ts';

export type TradingStudyInput = Pick<
  TradingBacktestInput,
  'days' | 'costs' | 'benchmark' | 'executionBasis'
> & {
  plan: TradingStrategyPlan;
  scope: 'sample' | 'full';
  readiness?: { throughput: boolean; retention: boolean; universeFrozen: boolean };
  forward: readonly TradingForwardInput[];
};
type Score = {
  version: string;
  status: 'passed' | 'rejected' | 'held';
  excess: number;
  drawdown: number;
  downside: number;
  worstStress: number;
  relativeMomentum: boolean;
  completeOnly: boolean;
};

function byPerformance(a: Score, b: Score) {
  return (
    b.excess - a.excess ||
    a.drawdown - b.drawdown ||
    a.downside - b.downside ||
    a.version.localeCompare(b.version)
  );
}
export function rankTradingStudy(scores: readonly Score[]) {
  const pending = scores
    .filter(
      (s) =>
        s.status === 'passed' &&
        [s.excess, s.drawdown, s.downside, s.worstStress].every(Number.isFinite),
    )
    .sort(byPerformance);
  const ranking: string[] = [];
  while (pending.length) {
    const leader = pending[0];
    const group = pending.filter(
      (s) => leader.excess - s.excess <= 1 && Math.abs(leader.drawdown - s.drawdown) <= 2,
    );
    group.sort(
      (a, b) =>
        b.worstStress - a.worstStress ||
        Number(a.relativeMomentum) - Number(b.relativeMomentum) ||
        Number(b.completeOnly) - Number(a.completeOnly) ||
        byPerformance(a, b),
    );
    for (const member of group) {
      ranking.push(member.version);
      pending.splice(pending.indexOf(member), 1);
    }
  }
  return ranking;
}

export function runTradingStudy(input: TradingStudyInput) {
  const { plan, days, benchmark, costs, scope, forward, executionBasis, readiness } = input;
  const last = forward.at(-1);
  if (
    !last ||
    !days.length ||
    plan.universe !== 'us_three_market_common_120' ||
    plan.evaluation !== 'return_improvement' ||
    forward.some((d, i) => {
      const historical = days[days.length - forward.length + i];
      return (
        !historical ||
        !d.frame ||
        !isDeepStrictEqual(d.frame, historical.frame) ||
        d.date !== historical.frame.date ||
        d.observedAt !== d.frame.asOf ||
        (d.valuation !== null &&
          (d.valuation.krwPerUsdHundredths !== String(historical.krwPerUsdHundredths) ||
            d.valuation.cashTransferUsdCents !== '0')) ||
        d.review
      );
    })
  )
    throw new RangeError('Incomparable observations');
  const full = scope === 'full';
  if (
    full &&
    (!readiness?.throughput ||
      !readiness.retention ||
      !readiness.universeFrozen ||
      executionBasis ||
      days.some(
        (d) =>
          d.frame.universe !== 'point_in_time' ||
          d.frame.reasons.includes('SAMPLE_NOT_INDEPENDENT'),
      ))
  )
    throw new RangeError('Independent study not ready');
  const initialUsdCents = (1000000n * 10000n) / days[0].krwPerUsdHundredths;
  const dates = days.map((d) => d.frame.date);
  const strategies = (['retain_uncertainty', 'complete_only'] as const).flatMap((policy) =>
    freezeTradingStrategies({ ...plan, study: { policy, scope } }),
  );
  const candidates = strategies.map((strategy) => {
    const accountId = `study-${strategy.version}`;
    let backtest = null;
    try {
      backtest = runTradingBacktest({
        strategy,
        days,
        benchmark,
        costs,
        initialUsdCents,
        executionBasis,
      });
    } catch (error) {
      if (!(error instanceof MissingBacktestPrice)) throw error;
    }
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'synthetic-study-')));
    try {
      const settings = {
        source: 'synthetic' as const,
        strategy,
        accountId,
        initialKrw: String(
          (initialUsdCents * days[days.length - forward.length].krwPerUsdHundredths) / 10000n,
        ),
        cashUsdCents: String(initialUsdCents),
        dates: forward.map((d) => d.date),
      };
      createTradingForward(directory, settings);
      if (full) {
        createTradingAdjudication(directory, accountId);
        registerTradingCandidate(directory, accountId, directory, {
          dates,
          benchmark,
          costs,
          initialUsdCents,
        });
      }
      const records = [];
      for (const observation of forward) {
        const actions = days[days.length - forward.length + records.length].actions;
        const day = runTradingForwardDay(directory, settings, { ...observation, actions });
        records.push(day);
        if (day.status === 'account_missing') break;
      }
      const report = readTradingReport(
        {
          directory,
          retentionDays:
            Math.ceil((Date.parse(last.date) - Date.parse(forward[0].date)) / 86400000) + 2,
        },
        { accountId, strategyVersion: strategy.version },
        last.observedAt,
      );
      const verdict = full
        ? adjudicateTradingStrategy(directory, accountId, strategy.version, last.date, days)
        : null;
      const comparable = backtest?.coverage.every((day) =>
        day.reasons.every(
          (reason) =>
            ['SAMPLE_NOT_INDEPENDENT', 'SURVIVORSHIP_BIAS'].includes(reason) ||
            (executionBasis &&
              [
                'NEXT_OPEN_APPROXIMATION',
                'DAILY_OPEN_ONLY',
                'PRICE_PROVENANCE_UNCONFIRMED',
                'QUOTE_PROVENANCE_UNCONFIRMED',
                'TRADE_CONDITIONS_UNCONFIRMED',
                'ORDER_WINDOW_UNCONFIRMED',
              ].includes(reason)),
        ),
      );
      const performance =
        comparable && backtest
          ? studyPerformance(backtestBook(backtest.paths.base), initialUsdCents)
          : null;
      return { strategy, accountId, backtest, performance, records, report, verdict };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const pairs = candidates.slice(0, 4).map((base, i) => {
    const alternative = candidates[i + 4];
    return {
      base: base.strategy.version,
      alternative: alternative.strategy.version,
      backtest:
        base.backtest && alternative.backtest && base.performance && alternative.performance
          ? additionalBuys(
              backtestBook(base.backtest.paths.base),
              backtestBook(alternative.backtest.paths.base),
            )
          : null,
      forward:
        base.report.study && alternative.report.study
          ? additionalBuys(forwardBook(base.records), forwardBook(alternative.records))
          : null,
    };
  });
  const ranking = rankTradingStudy(
    candidates.flatMap(({ strategy, backtest, performance, verdict, report }) => {
      if (
        !performance ||
        !verdict ||
        !report.study ||
        !backtest?.independent ||
        verdict.asOf !== last.date
      )
        return [];
      const { base, ...stress } = backtest.paths;
      return [
        {
          version: strategy.version,
          status: verdict.status,
          excess: base.againstBenchmark.excessCagrPoints,
          drawdown: base.maxDrawdownPercent,
          downside: performance.downside,
          worstStress: Math.min(
            ...Object.values(stress).map((s) => s.againstBenchmark.excessCagrPoints),
          ),
          relativeMomentum: strategy.relativeMomentum,
          completeOnly: strategy.study?.policy === 'complete_only',
        },
      ];
    }),
  );
  return { candidates, pairs, ranking, liveEligible: false };
}
