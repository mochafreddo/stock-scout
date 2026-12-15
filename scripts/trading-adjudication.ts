import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { privateStateDirectory } from './candidate-telegram.ts';
import { usDate, validDate } from './toss-sessions.ts';
import type { TradingBacktestResult } from './trading-backtest.ts';
import { runTradingBacktest, type TradingBacktestInput } from './trading-backtest.ts';
import {
  decisionDigest,
  forwardReviewEvidence,
  readTradingForward,
  type TradingForwardPlan,
} from './trading-forward.ts';
import { evaluateTradingStrategy, type TradingStrategy } from './trading-strategy.ts';

const scenarios = ['base', 'slippage', 'buyMiss', 'buyHalf', 'sellMiss', 'sellHalf'] as const;
type Scenario = keyof TradingBacktestResult['paths'];
type Difference = TradingBacktestResult['paths']['base']['againstBenchmark'];
type Comparison = { againstBenchmark: Difference; againstIncumbent?: Difference };

export function assessTradingScenarios(
  evaluation: TradingStrategy['evaluation'],
  paths: Record<Scenario, Comparison>,
  replacement: boolean,
) {
  return scenarios.filter((name) => {
    const { againstBenchmark, againstIncumbent } = paths[name];
    const references = replacement ? [againstBenchmark, againstIncumbent] : [againstBenchmark];
    return references.some((reference) => {
      if (!reference) return true;
      const { excessCagrPoints, drawdownReductionPoints } = reference;
      if (evaluation === 'return_improvement')
        return !(name === 'base' ? excessCagrPoints >= 2 : excessCagrPoints > 0);
      return !(
        excessCagrPoints >= -1 &&
        (name === 'base' ? drawdownReductionPoints >= 5 : drawdownReductionPoints > 0)
      );
    });
  });
}

type Plan = Omit<TradingBacktestInput, 'strategy' | 'days'> & { dates: readonly string[] };
type Candidate = {
  forwardDirectory: string;
  forwardPlan: TradingForwardPlan;
  dates: readonly string[];
  benchmark: Plan['benchmark'];
  costs: Plan['costs'];
  incumbent?: TradingStrategy;
  result: Verdict;
  evidence?: { through: string; digest: string };
};
type Verdict = {
  liveEligible: false;
  evaluation: TradingStrategy['evaluation'];
  incumbentVersion?: string;
  replacementCostUsdCents?: string;
  paths?: Record<string, Comparison>;
  lossPaths?: Scenario[];
  failedPaths?: Scenario[];
  trades?: number;
  forwardTrades?: number;
  from?: string;
  forwardFrom?: string;
  version: string;
  status: 'held' | 'rejected' | 'passed';
  reason:
    | 'scheduled'
    | 'evidence'
    | 'period'
    | 'sample'
    | 'qualified'
    | 'performance'
    | 'forward_loss'
    | 'scenario_loss';
  asOf: string | null;
  nextDecision: string | null;
};
type Action = 'adopt' | 'replace' | 'discard';
type Decision = {
  action: Action;
  version: string;
  reason: string;
  at: string;
  previous: string | null;
};
type Book = { accountId: string; candidates: Candidate[]; history: Decision[] };

function checksum(data: string) {
  return createHash('sha256').update(data).digest('hex');
}

function openBook(directory: string, create: boolean) {
  if (!privateStateDirectory(directory)) throw new Error('Unsafe review directory');
  const path = join(directory, 'synthetic-adjudication.sqlite');
  const fd = openSync(
    path,
    constants.O_RDWR |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK |
      (create ? constants.O_CREAT | constants.O_EXCL : 0),
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600
    )
      throw new Error('Unsafe review file');
  } finally {
    closeSync(fd);
  }
  return new DatabaseSync(path, { timeout: 2500 });
}

function save(db: DatabaseSync, book: Book) {
  const data = JSON.stringify(book);
  if (
    db.prepare('INSERT OR REPLACE INTO reviews VALUES (1,?,?)').run(data, checksum(data))
      .changes !== 1
  )
    throw new Error('Review save failed');
  db.exec('COMMIT');
}

export function createTradingAdjudication(directory: string, accountId: string) {
  if (!accountId.trim()) throw new RangeError('Missing account');
  const db = openBook(directory, true);
  try {
    db.exec(
      'BEGIN EXCLUSIVE; CREATE TABLE reviews(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL,digest TEXT NOT NULL)',
    );
    save(db, { accountId, candidates: [], history: [] });
  } finally {
    db.close();
  }
}

function access<T>(
  directory: string,
  accountId: string,
  operation: (book: Book) => T,
  write = true,
) {
  const db = openBook(directory, false);
  try {
    db.exec('PRAGMA synchronous=EXTRA; BEGIN IMMEDIATE');
    const row = db.prepare('SELECT data,digest FROM reviews WHERE id=1').get();
    if (typeof row?.data !== 'string' || checksum(row.data) !== row.digest)
      throw new Error('Review integrity failure');
    const book: Book = JSON.parse(row.data);
    if (accountId !== book.accountId) throw new RangeError('Wrong review account');
    const result = operation(book);
    if (write) save(db, book);
    return result;
  } finally {
    db.close();
  }
}

function availableAction(
  result: Verdict,
  adopted: string | null,
  history: Decision[],
): Action | null {
  if (result.version === adopted) return 'discard';
  if (
    result.status !== 'passed' ||
    (result.incumbentVersion ?? null) !== adopted ||
    history.some((d) => d.version === result.version)
  )
    return null;
  return adopted ? 'replace' : 'adopt';
}

function view(book: Book) {
  const last = book.history.at(-1);
  const adopted = last && last.action !== 'discard' ? last.version : null;
  const results = book.candidates.map((c) => c.result);
  return {
    adopted,
    history: book.history,
    results,
    actions: new Map(
      results.map((result) => [result.version, availableAction(result, adopted, book.history)]),
    ),
    liveEligible: false as const,
    revision: checksum(JSON.stringify(book)),
  };
}

export function readTradingAdjudication(directory: string, accountId: string) {
  return access(directory, accountId, view, false);
}

export function submitTradingDecision(directory: string, accountId: string, form: URLSearchParams) {
  return access(directory, accountId, (book) => {
    const { adopted, history, actions, revision } = view(book);
    const fields = ['version', 'action', 'revision', 'reason'];
    if ([...form.keys()].some((key) => !fields.includes(key) || form.getAll(key).length !== 1))
      return false;
    const version = form.get('version');

    const reason = form.get('reason')?.trim() ?? '';
    if (!version || revision !== form.get('revision') || reason.length > 200) return false;
    const action = actions.get(version);
    if (!action || action !== form.get('action') || (action === 'discard' && !reason)) return false;
    history.push({ action, version, reason, previous: adopted, at: new Date().toISOString() });
    return true;
  });
}

export function registerTradingCandidate(
  directory: string,
  accountId: string,
  forwardDirectory: string,
  plan: Plan,
) {
  return access(directory, accountId, (book) => {
    const { plan: forwardPlan, days } = readTradingForward(forwardDirectory);
    const { strategy } = forwardPlan;
    const { dates, benchmark, costs, replacement } = plan;
    const incumbent = replacement?.incumbent;
    const adopted = view(book).adopted;
    if (replacement) {
      const prior = book.candidates.find((c) => c.result.version === adopted);
      if (
        !prior ||
        !incumbent ||
        !isDeepStrictEqual(prior.forwardPlan.strategy, incumbent) ||
        !isDeepStrictEqual(prior.dates, dates) ||
        !isDeepStrictEqual(prior.costs, costs) ||
        !isDeepStrictEqual(prior.benchmark, benchmark) ||
        prior.forwardPlan.cashUsdCents !== forwardPlan.cashUsdCents ||
        incumbent.evaluation !== strategy.evaluation ||
        incumbent.from !== strategy.from ||
        incumbent.through !== strategy.through ||
        incumbent.feeBps !== strategy.feeBps ||
        typeof replacement.costUsdCents !== 'bigint' ||
        replacement.costUsdCents < 0n ||
        replacement.costUsdCents >= plan.initialUsdCents
      )
        throw new RangeError('Incomparable incumbent');
    }
    if (
      strategy.study?.scope === 'sample' ||
      forwardPlan.accountId !== accountId ||
      days.length ||
      forwardPlan.source !== 'synthetic' ||
      book.candidates.some((c) => c.result.version === strategy.version) ||
      plan.initialUsdCents !== BigInt(forwardPlan.cashUsdCents) ||
      dates.some(
        (date, i) =>
          !validDate(date) ||
          date < strategy.from ||
          date > strategy.through ||
          (i > 0 && date <= dates[i - 1]),
      ) ||
      !isDeepStrictEqual(dates.slice(-forwardPlan.dates.length), forwardPlan.dates)
    )
      throw new RangeError('Invalid or duplicate candidate');
    const result: Verdict = {
      liveEligible: false,
      evaluation: strategy.evaluation,
      incumbentVersion: incumbent?.version,
      replacementCostUsdCents: replacement?.costUsdCents.toString(),
      version: strategy.version,
      status: 'held',
      reason: 'scheduled',
      nextDecision: strategy.decisionDates[0],
      asOf: null,
    };
    book.candidates.push({
      forwardDirectory,
      forwardPlan,
      dates,
      benchmark,
      costs,
      incumbent,
      result,
    });
    return result;
  });
}

function coversMonths(start: string, end: string, months: number) {
  const [year, month, day] = start.split('-').map(Number);
  const target = month - 1 + months;
  const last = new Date(Date.UTC(year, target + 1, 0)).getUTCDate();
  return Date.parse(end) + 86400000 >= Date.UTC(year, target, Math.min(day, last));
}

export function adjudicateTradingStrategy(
  directory: string,
  accountId: string,
  version: string,
  asOf: string,
  days: TradingBacktestInput['days'],
) {
  return access(directory, accountId, (book) => {
    const candidate = book.candidates.find((c) => c.result.version === version);
    if (!candidate || !validDate(asOf)) throw new RangeError('Unknown review');
    const { result } = candidate;
    if (result.status !== 'held') return result;
    if (days.some((day) => day.frame.date > asOf))
      throw new RangeError('Unexpected future evidence');
    const forward = readTradingForward(candidate.forwardDirectory);
    if (!isDeepStrictEqual(forward.plan, candidate.forwardPlan))
      throw new RangeError('Forward plan changed');
    function confirmedOn(day: Forward['days'][number]) {
      return usDate.format(new Date(day.reconciledAt ?? day.observedAt));
    }
    function digest(through: string) {
      const recorded = forward.days.filter((d) => d.date <= through);
      return checksum(
        JSON.stringify(
          [
            days.filter((d) => d.frame.date <= through),
            forward.plan.reportRetentionDays === undefined
              ? recorded
              : recorded.map(forwardReviewEvidence),
          ],
          (_, v) => (typeof v === 'bigint' ? String(v) : v),
        ),
      );
    }
    const { evidence } = candidate;
    if (evidence && (evidence.through > asOf || digest(evidence.through) !== evidence.digest))
      throw new RangeError('Reviewed evidence changed');
    const loss = forward.days.find(
      (day) =>
        day.date <= asOf &&
        confirmedOn(day) <= asOf &&
        day.risk.measuredStage !== null &&
        day.risk.measuredStage >= 20,
    );
    if (loss) {
      result.status = 'rejected';
      result.reason = 'forward_loss';
      result.nextDecision = null;
      result.asOf = confirmedOn(loss);
      return result;
    }
    const checkpoints = forward.plan.strategy.decisionDates.filter((date) => date < asOf);
    for (const date of [...checkpoints, asOf]) {
      if (result.status !== 'held') break;
      if (date !== result.nextDecision && date !== asOf) continue;
      const prefix = days.filter((d) => d.frame.date <= date);
      const replay = backtestPeriod(candidate, date, prefix);
      if (replay?.riskBreach) {
        result.lossPaths = scenarios.filter((key) => replay.paths[key].riskBreach);
        result.status = 'rejected';
        result.reason = 'scenario_loss';
        result.nextDecision = null;
        result.asOf = date;
        break;
      }
      if (!replay || !matchesForward(forward, date, prefix)) {
        if (date === result.nextDecision) result.reason = 'evidence';
        continue;
      }
      if (date === result.nextDecision) evaluate(candidate, forward, date, replay);
      if (result.reason !== 'evidence')
        candidate.evidence = { through: date, digest: digest(date) };
    }
    return result;
  });
}

type Forward = ReturnType<typeof readTradingForward>;
function matchesForward(forward: Forward, date: string, days: TradingBacktestInput['days']) {
  const frames = new Map(days.map((day) => [day.frame.date, day.frame]));
  return forward.plan.dates.every((expected, i) => {
    if (expected > date) return true;
    const day = forward.days[i];
    const frame = frames.get(expected);
    if (
      !day?.observed ||
      day.date !== expected ||
      !frame ||
      day.observedAt !== frame.asOf ||
      day.risk.measuredStage === null
    )
      return false;
    const { decisions } = evaluateTradingStrategy(forward.plan.strategy, frame);
    const expired = day.status === 'expired';
    if (
      expired
        ? day.decisionsDigest !== decisionDigest(decisions)
        : !isDeepStrictEqual(day.decisions, decisions)
    )
      return false;
    const orders = expired ? day.prices : day.orders;
    return orders.every((order) =>
      frame.listings.some(
        (row) =>
          [row.market, row.symbol, row.isinCode].filter(Boolean).join(':') === order.listingId &&
          row.execution?.price.price === order.referencePriceUsd,
      ),
    );
  });
}

function backtestPeriod(candidate: Candidate, date: string, days: TradingBacktestInput['days']) {
  const { strategy, cashUsdCents } = candidate.forwardPlan;
  const dates = candidate.dates.filter((d) => d <= date);
  if (
    !isDeepStrictEqual(
      dates,
      days.map((d) => d.frame.date),
    ) ||
    days.length < 2
  )
    return;
  try {
    const replacement =
      candidate.incumbent && candidate.result.replacementCostUsdCents !== undefined
        ? {
            incumbent: candidate.incumbent,
            costUsdCents: BigInt(candidate.result.replacementCostUsdCents),
          }
        : undefined;
    const replay = runTradingBacktest({
      strategy,
      replacement,
      initialUsdCents: BigInt(cashUsdCents),
      benchmark: candidate.benchmark,
      costs: candidate.costs,
      days,
    });
    if (replay.independent) return replay;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}

function evaluate(
  candidate: Candidate,
  forward: Forward,
  asOf: string,
  backtest: TradingBacktestResult,
) {
  const { result } = candidate;
  const { strategy } = forward.plan;
  result.asOf = asOf;
  result.from = backtest.from;
  result.forwardFrom = forward.observedDates.find((date) => date <= asOf);
  const observed = new Map(
    forward.days.filter((d) => d.observed).map((d) => [d.observedAt, d.date]),
  );
  const completed = new Set(
    forward.completedTrades.map((trade) =>
      JSON.stringify([
        trade.listingId,
        observed.get(trade.enteredAt),
        observed.get(trade.exitedAt),
      ]),
    ),
  );
  result.trades = backtest.independentTrades.length;
  result.forwardTrades = backtest.independentTrades.filter(({ listingId, entryDate, exitDate }) =>
    completed.has(JSON.stringify([listingId, entryDate, exitDate])),
  ).length;
  result.paths = Object.fromEntries(
    scenarios.map((key) => {
      const { againstBenchmark, againstIncumbent } = backtest.paths[key];
      return [
        key,
        againstIncumbent ? { againstBenchmark, againstIncumbent } : { againstBenchmark },
      ];
    }),
  );
  result.nextDecision = strategy.decisionDates[strategy.decisionDates.indexOf(asOf) + 1] ?? null;
  if (
    !coversMonths(backtest.from, backtest.through, 12) ||
    !result.forwardFrom ||
    !coversMonths(result.forwardFrom, backtest.through, 6)
  ) {
    result.reason = 'period';
    return;
  }
  if (
    result.trades < 30 ||
    result.forwardTrades < (backtest.from === result.forwardFrom ? 30 : 10)
  ) {
    result.reason = 'sample';
    return;
  }
  if (!backtest.completeScenarios) {
    result.reason = 'evidence';
    result.nextDecision = asOf;
    return;
  }
  const failed = assessTradingScenarios(strategy.evaluation, backtest.paths, !!candidate.incumbent);
  result.failedPaths = failed;
  result.status = failed.length ? 'rejected' : 'passed';
  result.reason = failed.length ? 'performance' : 'qualified';
  result.nextDecision = null;
}
