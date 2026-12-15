import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { privateStateDirectory } from './candidate-telegram.ts';
import { parseSessionInterval, usDate, validDate } from './toss-sessions.ts';
import {
  compareNonnegativeDecimals,
  laterThan,
  positiveDecimal,
  record,
  validTime,
} from './toss-values.ts';
import { adjustPosition, type TradingBacktestInput } from './trading-backtest.ts';
import { allocatePortfolio, type PortfolioAccount } from './trading-portfolio.ts';
import type { TradingReplayFrame } from './trading-replay.ts';
import { type RiskJournal, type RiskReview, simulateTradingRisk } from './trading-risk.ts';
import {
  evaluateTradingStrategy,
  freezeTradingStrategies,
  type TradingStrategy,
  type TradingStrategyResult,
} from './trading-strategy.ts';

export type TradingForwardPlan = {
  source: 'synthetic';
  strategy: TradingStrategy;
  accountId: string;
  initialKrw: string;
  cashUsdCents: string;
  dates: readonly string[];
  reportRetentionDays?: number;
};
export type TradingForwardInput = {
  date: string;
  observedAt: string;
  frame: TradingReplayFrame | null;
  valuation: {
    krwPerUsdHundredths: string;
    cashTransferUsdCents: string;
    marksUsd: Record<string, string>;
  } | null;
  fillBps: Record<string, number>;
  paused: boolean;
  actions?: TradingBacktestInput['days'][number]['actions'];
  review?: RiskReview;
};
type Order = {
  listingId: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'partial' | 'unfilled';
  referencePriceUsd: string;
  plannedUsdCents?: string;
  plannedQuantityMicros?: string;
  amountUsdCents: string;
  feeUsdCents: string;
  quantityMicros: string;
};
type Position = { listingId: string; quantityMicros: string; enteredAt: string };
export type TradingForwardDay = {
  date: string;
  observedAt: string;
  status:
    | 'no_signal'
    | 'missing_data'
    | 'missed'
    | 'paused'
    | 'held'
    | 'traded'
    | 'unfilled'
    | 'risk_restricted'
    | 'interrupted'
    | 'account_missing'
    | 'reconciled';
  reconciledAt?: string;
  adjustments?: ReturnType<typeof adjustPosition>[];
  usd?: { equityCents: string; transferCents: string; beforeTransferCents: string };
  risk: {
    stage: number;
    currentStage: number;
    measuredStage: number | null;
    reviewResult: ReturnType<typeof simulateTradingRisk>['history'][number]['reviewResult'];
    pnlKrwE4: string;
    lossKrwE4: string | null;
    canBuy: boolean;
    canSell: boolean;
  };
  reasons: string[];
  observed: boolean;
  decisions: TradingStrategyResult['decisions'];
  orders: Order[];
  cashUsdCents: string;
  positions: Position[];
  completedTrades: { listingId: string; enteredAt: string; exitedAt: string }[];
  excluded: { listingId: string; reason: string }[];
};
export function forwardReviewEvidence(day: TradingForwardDay | ExpiredDay): ExpiredDay {
  if (day.status === 'expired') return day;
  return {
    status: 'expired',
    date: day.date,
    observedAt: day.observedAt,
    reconciledAt: day.reconciledAt,
    observed: day.observed,
    completedTrades: day.completedTrades,
    risk: { measuredStage: day.risk.measuredStage },
    digest: createHash('sha256').update(JSON.stringify(day)).digest('hex'),
    decisionsDigest: decisionDigest(day.decisions),
    prices: day.orders.map(({ listingId, referencePriceUsd }) => ({
      listingId,
      referencePriceUsd,
    })),
  };
}

export function decisionDigest(decisions: TradingForwardDay['decisions']) {
  return createHash('sha256').update(JSON.stringify(decisions)).digest('hex');
}

type Balances = Pick<TradingForwardDay, 'positions' | 'cashUsdCents'>;
type ExpiredDay = Pick<
  TradingForwardDay,
  'date' | 'observedAt' | 'reconciledAt' | 'observed' | 'completedTrades'
> & {
  status: 'expired';
  risk: Pick<TradingForwardDay['risk'], 'measuredStage'>;
  digest: string;
  decisionsDigest: string;
  prices: Pick<Order, 'listingId' | 'referencePriceUsd'>[];
};
type State = {
  plan: TradingForwardPlan;
  days: (TradingForwardDay | ExpiredDay)[];
  journal: RiskJournal;
  expiredAsOf?: string;
  carry?: Balances;
};

function open(directory: string, create: boolean) {
  if (!privateStateDirectory(directory)) throw new Error('Unsafe forward directory');
  const path = join(directory, 'synthetic-forward.sqlite');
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
      stat.uid !== process.getuid?.() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600
    )
      throw new Error('Unsafe forward file');
  } finally {
    closeSync(fd);
  }
  const db = new DatabaseSync(path, { timeout: 2500 });
  try {
    // Exclusive mode would retain the shared lock taken by synchronous before BEGIN.
    db.exec(
      'PRAGMA secure_delete=ON; PRAGMA synchronous=EXTRA; BEGIN EXCLUSIVE; PRAGMA locking_mode=EXCLUSIVE;',
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function riskScope(plan: TradingForwardPlan) {
  return {
    accountId: plan.accountId,
    strategyVersion: plan.strategy.version,
    initialKrw: BigInt(plan.initialKrw),
  };
}

export function createTradingForward(directory: string, plan: TradingForwardPlan) {
  const { strategy, dates } = plan;
  if (
    plan.source !== 'synthetic' ||
    (plan.reportRetentionDays !== undefined &&
      (!Number.isSafeInteger(plan.reportRetentionDays) || plan.reportRetentionDays <= 0)) ||
    !freezeTradingStrategies(strategy).some((candidate) =>
      isDeepStrictEqual(strategy, candidate),
    ) ||
    !dates.length ||
    dates.some(
      (date, i) =>
        !validDate(date) ||
        date < strategy.from ||
        date > strategy.through ||
        (i > 0 && date <= dates[i - 1]),
    ) ||
    !/^[1-9]\d*$/.test(plan.cashUsdCents) ||
    !/^[1-9]\d*$/.test(plan.initialKrw)
  )
    throw new RangeError('Invalid simulation scope');
  const { journal } = simulateTradingRisk(riskScope(plan), []);
  const db = open(directory, true);
  try {
    db.exec(
      'CREATE TABLE simulation (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL, digest TEXT NOT NULL)',
    );
    save(db, { plan, days: [], journal });
  } finally {
    db.close();
  }
}

function load(db: DatabaseSync): State {
  const row = db.prepare('SELECT data,digest FROM simulation WHERE id=1').get();
  if (
    typeof row?.data !== 'string' ||
    row.digest !== createHash('sha256').update(row.data).digest('hex')
  )
    throw new Error('Forward record integrity failure');
  return JSON.parse(row.data);
}

function expireDetails(state: State, asOf: string) {
  const limit = state.plan.reportRetentionDays;
  if (limit === undefined) return 0;
  let count = 0;
  for (const [i, day] of state.days.entries()) {
    if (day.status === 'expired' || !laterThan(asOf, day.observedAt, limit * 86400)) continue;
    if (
      i === state.days.length - 1 &&
      (state.days.length < state.plan.dates.length || state.journal.pendingDate)
    )
      state.carry = { positions: day.positions, cashUsdCents: day.cashUsdCents };
    state.days[i] = forwardReviewEvidence(day);
    count++;
  }
  return count;
}

export function expireTradingForwardReports(
  directory: string,
  plan: TradingForwardPlan,
  asOf: string,
) {
  if (plan.source !== 'synthetic' || !validTime(asOf) || plan.reportRetentionDays === undefined)
    throw new RangeError('Invalid retention policy');
  const db = open(directory, false);
  try {
    const state = load(db);
    if (!isDeepStrictEqual(plan, state.plan)) throw new RangeError('Wrong simulation scope');
    if (state.expiredAsOf && !laterThan(asOf, state.expiredAsOf)) return 0;
    const count = expireDetails(state, asOf);
    state.expiredAsOf = asOf;
    save(db, state);
    return count;
  } finally {
    db.close();
  }
}

function save(db: DatabaseSync, state: State) {
  const data = JSON.stringify(state);
  const digest = createHash('sha256').update(data).digest('hex');
  if (db.prepare('INSERT OR REPLACE INTO simulation VALUES(1,?,?)').run(data, digest).changes !== 1)
    throw new Error('Forward save failed');
  db.exec('COMMIT');
}

export function readTradingForward(directory: string) {
  const db = open(directory, false);
  try {
    const state = load(db);
    return {
      ...state,
      observedDates: state.days.filter((day) => day.observed).map((day) => day.date),
      actualAcceptance: false as const,
      completedTrades: state.days.flatMap((day) => day.completedTrades),
    };
  } finally {
    db.close();
  }
}

function usdCentsPerMicroshare(price: string, slippage: number) {
  if (!positiveDecimal(price)) throw new RangeError('Invalid price');
  const [whole, fraction = ''] = price.split('.');
  return {
    numerator: BigInt(whole + fraction) * BigInt(10000 + slippage),
    denominator: 10n ** BigInt(fraction.length) * 10000n * 10000n,
  };
}

function observation(
  input: TradingForwardInput,
  evaluation: TradingStrategyResult | null,
  prior?: Pick<TradingForwardDay, 'date'>,
) {
  const { date, observedAt, frame } = input;
  const observedDate = usDate.format(new Date(observedAt));
  if (observedDate < date) throw new RangeError('Invalid observation');
  if (input.paused === true) return 'paused';
  if (input.paused !== false) throw new RangeError('Invalid pause state');
  if (observedDate > date) return 'missed';
  if (!frame?.session || frame.date !== date || !evaluation) return 'missing_data';
  const session = parseSessionInterval(frame.session, date, 'regularMarket');
  if (
    typeof session === 'string' ||
    !validTime(frame.session.availableAt) ||
    laterThan(frame.session.availableAt, observedAt)
  )
    return 'missing_data';
  if (!laterThan(session.startTime, observedAt, -1200) || !laterThan(session.endTime, observedAt))
    return 'missed';
  if (laterThan(session.startTime, observedAt, -900)) throw new RangeError('Observation too early');
  if (
    frame.asOf !== observedAt ||
    (!evaluation.independent &&
      !(
        evaluation.strategy.study?.scope === 'sample' &&
        frame.universe === 'point_in_time' &&
        evaluation.reasons.every((r) => r === 'SAMPLE_NOT_INDEPENDENT')
      )) ||
    evaluation.decisions.some(
      (d) => d.hold === 'STALE_MARKET' || (d.signalDate && prior && d.signalDate !== prior.date),
    )
  )
    return 'missing_data';
  return null;
}

function markAccount(
  valuation: TradingForwardInput['valuation'],
  positions: Position[],
  priorCash: bigint,
  prices: Map<string, string | undefined>,
) {
  if (
    !valuation ||
    !/^[1-9]\d*$/.test(valuation.krwPerUsdHundredths) ||
    !/^-?(0|[1-9]\d*)$/.test(valuation.cashTransferUsdCents) ||
    positions.some(({ listingId }) => {
      const mark = valuation.marksUsd[listingId];
      const price = prices.get(listingId);
      return (
        !positiveDecimal(mark) ||
        (price !== undefined && compareNonnegativeDecimals(price, mark) !== 0)
      );
    })
  )
    return null;
  const holdings = positions.map(({ listingId, quantityMicros }) => {
    const { numerator, denominator } = usdCentsPerMicroshare(valuation.marksUsd[listingId], 0);
    return {
      listingId,
      currency: 'USD' as const,
      value: (BigInt(quantityMicros) * numerator) / denominator,
    };
  });
  const rate = BigInt(valuation.krwPerUsdHundredths);
  const transfer = BigInt(valuation.cashTransferUsdCents);
  const beforeKrwE4 = holdings.reduce((total, row) => total + row.value, priorCash) * rate;
  const cash = priorCash + transfer;
  const account = {
    cashUsdCents: cash,
    availableUsdCents: cash,
    cashKrw: 0n,
    krwPerUsdHundredths: rate,
    holdings,
    reservations: [],
    triggeredConditions: [],
  };
  const flows =
    transfer === 0n ? [] : [{ kind: 'cash' as const, beforeKrwE4, amountKrwE4: transfer * rate }];
  return { account, flows };
}

export function runTradingForwardDay(
  directory: string,
  plan: TradingForwardPlan,
  input: TradingForwardInput,
): TradingForwardDay {
  const db = open(directory, false);
  try {
    const state = load(db);
    const { frame, date, observedAt, valuation } = input;
    if (!isDeepStrictEqual(plan, state.plan)) throw new RangeError('Wrong simulation scope');
    const reconciling = state.journal.pendingDate !== null;
    if (!validDate(date) || (state.journal.pendingDate ?? plan.dates[state.days.length]) !== date)
      throw new RangeError('Unexpected forward date');
    if (reconciling && frame !== null)
      throw new RangeError('Only valuation reconciliation is allowed');
    const prior = state.days.at(-1);
    if (
      !validTime(observedAt) ||
      (state.expiredAsOf && laterThan(state.expiredAsOf, observedAt)) ||
      (prior && laterThan(prior.reconciledAt ?? prior.observedAt, observedAt))
    )
      throw new RangeError('Invalid chronology');
    const balances = prior?.status === 'expired' ? state.carry : prior;
    if (prior && !balances) throw new Error('Missing simulation balances');
    delete state.carry;
    const evaluation = frame ? evaluateTradingStrategy(plan.strategy, frame) : null;
    let hold: TradingForwardDay['status'] | null = observation(input, evaluation, prior);
    const decisions = evaluation?.decisions ?? [];
    const reasons = evaluation?.reasons ?? ['DAY_EVIDENCE_MISSING'];
    const prices = new Map(
      frame?.listings.map((row) => [
        [row.market, row.symbol, row.isinCode].filter(Boolean).join(':'),
        row.execution?.price.price,
      ]),
    );
    if (plan.strategy.study && valuation) {
      for (const { listingId } of balances?.positions ?? []) {
        if (
          !prices.get(listingId) &&
          decisions.some(
            (d) =>
              d.listingId === listingId &&
              ['RECENT_BAR_MISSING', 'INSUFFICIENT_HISTORY'].includes(d.reason),
          )
        )
          prices.set(listingId, valuation.marksUsd[listingId]);
      }
    }
    if (
      !hold &&
      balances?.positions.some(({ listingId }) => !positiveDecimal(prices.get(listingId)))
    ) {
      reasons.push('HOLDING_UNCONFIRMED');
      hold = 'missing_data';
    }
    let priorCash = BigInt(balances?.cashUsdCents ?? plan.cashUsdCents);
    const positions = structuredClone(balances?.positions ?? []);
    const adjustments: ReturnType<typeof adjustPosition>[] = [];
    if (input.actions?.length && (!plan.strategy.study || reconciling))
      throw new RangeError('Unexpected corporate actions');
    for (const action of input.actions ?? []) {
      const position = positions.find((p) => p.listingId === action.listingId);
      if (!position) continue;
      if (adjustments.some((a) => a.listingId === position.listingId))
        throw new RangeError('Duplicate action');
      const adjustment = adjustPosition(BigInt(position.quantityMicros), action);
      adjustments.push(adjustment);
      priorCash += BigInt(adjustment.dividendCents);
      position.quantityMicros = adjustment.quantityMicros;
    }
    const marked = markAccount(valuation, positions, priorCash, hold ? new Map() : prices);
    const account = marked?.account ?? null;
    const cash = account?.cashUsdCents ?? priorCash;
    const flows = marked?.flows ?? null;
    const risk = simulateTradingRisk(
      riskScope(plan),
      [{ date, accountId: plan.accountId, review: input.review, account, flows }],
      state.journal,
    );
    state.journal = risk.journal;
    const measurement = risk.blockedReason ? null : risk.history.at(-1);
    const pending: TradingForwardDay = {
      date,
      observedAt,
      status: 'interrupted',
      decisions,
      reasons,
      observed: false,
      orders: [],
      cashUsdCents: String(cash),
      positions,
      ...(adjustments.length && { adjustments }),
      completedTrades: [],
      excluded: [],
      risk: {
        stage: risk.stage,
        currentStage: risk.currentStage,
        measuredStage: measurement?.currentStage ?? null,
        reviewResult: measurement?.reviewResult ?? null,
        pnlKrwE4: String(risk.pnlKrwE4),
        lossKrwE4: measurement ? String(measurement.lossKrwE4) : null,
        canBuy: risk.canBuy,
        canSell: risk.canSell,
      },
    };
    if (reconciling && prior) {
      if (!account) throw new RangeError('Incomplete reconciliation');
      const fixed: TradingForwardDay = {
        ...(prior.status === 'expired' ? pending : prior),
        observedAt: prior.observedAt,
        status: 'reconciled',
        risk: pending.risk,
        reconciledAt: observedAt,
        cashUsdCents: String(cash),
      };
      if (prior.status === 'expired') {
        prior.reconciledAt = observedAt;
        prior.risk.measuredStage = fixed.risk.measuredStage;
        if (state.days.length < plan.dates.length)
          state.carry = { positions: fixed.positions, cashUsdCents: fixed.cashUsdCents };
      } else {
        state.days[state.days.length - 1] = fixed;
        expireDetails(state, observedAt);
      }
      save(db, state);
      return fixed;
    }
    state.days.push(pending);
    expireDetails(state, observedAt);
    if (hold || !evaluation || !account) {
      pending.status = account ? (hold ?? 'missing_data') : 'account_missing';
      save(db, state);
      return pending;
    }
    if (!record(input.fillBps)) throw new RangeError('Invalid fill');
    const result = settle(pending, account, evaluation, prices, input.fillBps, cash - priorCash);
    save(db, state);
    state.days[state.days.length - 1] = result;
    db.exec('BEGIN EXCLUSIVE');
    save(db, state);
    return result;
  } finally {
    db.close();
  }
}

function settle(
  pending: TradingForwardDay,
  account: PortfolioAccount,
  evaluation: TradingStrategyResult,
  prices: Map<string, string | undefined>,
  fillBps: TradingForwardInput['fillBps'],
  transfer: bigint,
): TradingForwardDay {
  const { strategy, decisions } = evaluation;
  const { risk, observedAt } = pending;
  let cash = account.cashUsdCents;
  const positions = new Map(pending.positions.map((p) => [p.listingId, p]));
  const { allocations, excluded } = allocatePortfolio(
    account,
    risk.canBuy ? evaluation.buySignals : [],
    BigInt(strategy.feeBps),
  );
  if (!risk.canBuy)
    for (const { listingId } of evaluation.buySignals)
      excluded.push({ listingId, reason: 'buy_stop' });
  const orders: Order[] = [];
  const completedTrades: TradingForwardDay['completedTrades'] = [];
  function fill(listingId: string, side: 'buy' | 'sell', planned: bigint) {
    const price = prices.get(listingId);
    if (!price) throw new RangeError('Missing execution price');
    const bps = fillBps[listingId];
    if (!Number.isInteger(bps) || bps < 0 || bps > 10000) throw new RangeError('Invalid fill');
    const buy = side === 'buy';
    const { numerator, denominator } = usdCentsPerMicroshare(
      price,
      buy ? strategy.slippageBps : -strategy.slippageBps,
    );
    const filled = (planned * BigInt(bps)) / 10000n;
    const quantity = buy ? (filled * denominator) / numerator : filled;
    const amount = buy ? filled : (filled * numerator) / denominator;
    const executed = amount > 0n && quantity > 0n;
    const fee = (amount * BigInt(strategy.feeBps) + 9999n) / 10000n;
    orders.push({
      listingId,
      side,
      status: !executed ? 'unfilled' : filled === planned ? 'filled' : 'partial',
      referencePriceUsd: price,
      ...(buy ? { plannedUsdCents: String(planned) } : { plannedQuantityMicros: String(planned) }),
      amountUsdCents: executed ? String(amount) : '0',
      feeUsdCents: executed ? String(fee) : '0',
      quantityMicros: executed ? String(quantity) : '0',
    });
    if (!executed) return;
    cash += (buy ? -amount : amount) - fee;
    const position = positions.get(listingId);
    const remaining = BigInt(position?.quantityMicros ?? 0) + (buy ? quantity : -quantity);
    const enteredAt = position?.enteredAt ?? observedAt;
    if (remaining === 0n) {
      positions.delete(listingId);
      completedTrades.push({ listingId, enteredAt, exitedAt: observedAt });
    } else positions.set(listingId, { listingId, quantityMicros: String(remaining), enteredAt });
  }
  for (const listingId of evaluation.sellListingIds) {
    const holding = positions.get(listingId);
    if (!holding) excluded.push({ listingId, reason: 'not_held' });
    else if (!risk.canSell) excluded.push({ listingId, reason: 'strategy_stop' });
    else fill(listingId, 'sell', BigInt(holding.quantityMicros));
  }
  for (const allocation of allocations)
    fill(allocation.listingId, 'buy', allocation.amountUsdCents);
  let status: TradingForwardDay['status'] = 'no_signal';
  if (orders.length) status = orders.every((o) => o.status === 'unfilled') ? 'unfilled' : 'traded';
  else if (excluded.some((row) => row.reason === 'buy_stop' || row.reason === 'strategy_stop'))
    status = 'risk_restricted';
  else if (
    decisions.some(
      (d) => d.signal === 'entry' || d.signal === 'exit' || d.reason === 'MOMENTUM_UNCONFIRMED',
    )
  )
    status = 'held';
  const before = account.holdings.reduce((sum, row) => sum + row.value, account.cashUsdCents);
  const equity = [...positions.values()].reduce((sum, { listingId, quantityMicros }) => {
    const price = prices.get(listingId);
    if (!price) throw new RangeError('Missing execution price');
    const { numerator, denominator } = usdCentsPerMicroshare(price, 0);
    return sum + (BigInt(quantityMicros) * numerator) / denominator;
  }, cash);
  return {
    ...pending,
    usd: {
      equityCents: String(equity),
      transferCents: String(transfer),
      beforeTransferCents: String(before - transfer),
    },
    status,
    observed: true,
    orders,
    cashUsdCents: String(cash),
    positions: [...positions.values()],
    completedTrades,
    excluded,
  };
}
