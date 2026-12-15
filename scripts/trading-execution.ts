import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { usDate } from './toss-sessions.ts';
import {
  compareNonnegativeDecimals,
  laterThan,
  nonnegativeDecimal,
  validTime,
} from './toss-values.ts';
import { reconcileTradingAccount, type TradingAccountSnapshot } from './trading-account.ts';
import { assessTradingRequestBudget } from './trading-data-access.ts';
import {
  insideOrderWindow,
  replayTradingHistory,
  type TradingReplayEvidence,
  type TradingReplayRequest,
} from './trading-replay.ts';
import {
  type RiskDay,
  type RiskJournal,
  type RiskReduction,
  type RiskScope,
  simulateTradingRisk,
} from './trading-risk.ts';
import {
  evaluateTradingStrategy,
  isCommonShareUniverse,
  type TradingStrategy,
} from './trading-strategy.ts';

type Day = TradingReplayEvidence['days'][number];
export type ExecutionPlan = {
  scanCompletedAt: string | null;
  day: Day;
  strategy: TradingStrategy;
  scope: RiskScope;
  asOf: string;
  evidence: TradingReplayRequest['evidence'];
};
export type ExecutionCheck = Pick<Day, 'prices' | 'quotes' | 'conditions'> & {
  asOf: string;
  strategyVersion: string;
  session: NonNullable<Day['calendar']>[number];
  snapshot: TradingAccountSnapshot;
  risk: { day: RiskDay; journal: RiskJournal } | null;
  reduction?: RiskReduction & { listingId: string; quantity: string };
  requiredRequests?: number;
  otherRequests: number;
  control: 'open' | 'buy_stop' | 'reduce_only' | 'stopped';
  fractional: boolean;
  maxBuyUsd: string;
  maxSellQuantity: string;
};
type Order = {
  market: 'US';
  currency: 'USD';
  symbol: string;
  orderType: 'MARKET';
  now: string;
  session: { opensAt: string; closesAt: string };
  clientOrderId: string;
} & ({ side: 'BUY'; orderAmount: string } | { side: 'SELL'; quantity: string });
export type ExecutionAttempt = {
  sessionKey: string;
  strategyVersion: string;
  listingId: string;
  signalDate: string;
  referenceClose: string;
  priceTime: string;
  quoteTime: string;
  orderableUntil: string;
  feeUsdCents?: string;
  order: Order;
};
type Receipt =
  | { status: 'accepted'; orderId: string }
  | { status: 'rejected' | 'invalid_input' | 'acceptance_unknown' };
type Refresh = ExecutionCheck | { hold: string };
/**
 * One synthetic account owner claims the account/date and supplies the saved risk journal
 * and a fresh snapshot per send. Count the POST in requiredRequests. Keep the control lock
 * from the durable record and final authorization through dispatch. Submit once to loopback,
 * save the receipt (or unresolved attempt) and reflect it in the next refresh.
 */
export type ExecutionOwner = {
  now: () => string;
  reconciledEnd?: (orderId: string) => boolean;
  claimSession: (key: string, independent: boolean) => boolean;
  refresh: (listingId: string) => Promise<Refresh> | Refresh;
  recordAttempt: (attempt: ExecutionAttempt) => boolean;
  authorize: (attempt: ExecutionAttempt) => boolean;
  submit: (order: Order) => Promise<Receipt>;
};
export type ExecutionResult =
  | ({ listingId: string } & Receipt)
  | { listingId?: string; status: 'held'; reason: string };

function accountedFor(
  snapshot: TradingAccountSnapshot,
  accepted: Map<string, Order>,
  reconciledEnd: ExecutionOwner['reconciledEnd'],
) {
  for (const [id, order] of accepted) {
    const row = snapshot.orders.data.find((row) => row.orderId === id);
    if (!row && reconciledEnd?.(id) === true) continue;
    if (!row || row.symbol !== order.symbol || row.side !== order.side || row.currency !== 'USD')
      return false;
    const actual = order.side === 'SELL' ? row.quantity : row.orderAmount;
    const expected = order.side === 'SELL' ? order.quantity : order.orderAmount;
    if (!nonnegativeDecimal(actual) || compareNonnegativeDecimals(actual, expected) !== 0)
      return false;
  }
  return true;
}

function signals(plan: ExecutionPlan) {
  const { day, asOf, evidence, strategy } = plan;
  const { date } = day;
  const replay = replayTradingHistory(
    { through: date, cutoffs: [{ date, asOf }], evidence },
    () => ({
      days: [
        {
          ...day,
          firstTradingDays: day.firstTradingDays?.filter(
            (row) =>
              validTime(plan.scanCompletedAt) &&
              validTime(row.availableAt) &&
              !laterThan(row.availableAt, plan.scanCompletedAt),
          ),
        },
      ],
      disclosures: [],
    }),
  );
  if (replay.status === 'held') return null;
  const [frame] = replay.frames;
  try {
    return {
      ...evaluateTradingStrategy(strategy, frame),
      session: frame.session,
      listings: frame.listings,
    };
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function usd(cents: bigint) {
  return `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

function orderHold(check: ExecutionCheck, order: Order, orderableUntil: string) {
  const limit = order.side === 'BUY' ? check.maxBuyUsd : check.maxSellQuantity;
  const size = order.side === 'BUY' ? order.orderAmount : order.quantity;
  if (!nonnegativeDecimal(limit) || compareNonnegativeDecimals(size, limit) > 0)
    return 'order_limit';
  const fractional = order.side === 'BUY' || order.quantity.includes('.');
  if (fractional && check.fractional !== true) return 'order_limit';
  const { opensAt, closesAt } = order.session;
  if (fractional && laterThan(order.now, closesAt, -3600)) return 'acceptance_closed';
  const end = Math.min(
    Date.parse(opensAt) + 1200000,
    Date.parse(closesAt) - (fractional ? 3600000 : 0),
    Date.parse(orderableUntil),
  );
  const { requiredRequests, otherRequests } = check;
  if (requiredRequests === 0 || otherRequests === undefined) return 'request_count_unconfirmed';
  const budget = assessTradingRequestBudget({
    requiredRequests,
    otherRequests,
    execution: 'single',
    windowMs: Math.max(1, end - Date.parse(order.now)),
  });
  return budget.status === 'held' ? budget.reason : null;
}

type SessionRisk = { prior?: RiskJournal['entries']; stage: number };

function riskHold(
  active: SessionRisk,
  plan: ExecutionPlan,
  check: ExecutionCheck,
  listingId: string,
  order: Order,
  equity: bigint,
) {
  const { risk, control, reduction } = check;
  if (!risk || !['open', 'buy_stop', 'reduce_only'].includes(control)) return 'control_unconfirmed';
  const { journal, day } = risk;
  const last = journal?.entries.at(-1);
  if (
    !last ||
    journal.pendingDate !== null ||
    day.date !== plan.day.date ||
    last.date !== day.date ||
    last.equityKrwE4 !== String(equity)
  )
    return 'risk_unconfirmed';
  const prior = journal.entries.slice(0, -1);
  if (active.prior && !isDeepStrictEqual(active.prior, prior)) return 'risk_unconfirmed';
  const sale =
    order.side === 'SELL' &&
    reduction?.listingId === listingId &&
    reduction.quantity === order.quantity
      ? reduction
      : undefined;
  try {
    const { intraday, ...valuation } = last;
    const reviewed = simulateTradingRisk(plan.scope, [day], { ...journal, entries: prior }, sale);
    if (
      reviewed.blockedReason ||
      !isDeepStrictEqual(reviewed.journal.entries.at(-1), { review: undefined, ...valuation })
    )
      return 'risk_unconfirmed';
    active.prior ??= structuredClone(prior);
    const stage = intraday ? simulateTradingRisk(plan.scope, [], journal).stage : reviewed.stage;
    if (active.stage >= 20 && stage < active.stage) return 'risk_unconfirmed';
    active.stage = stage;
    if (order.side === 'BUY') return stage < 20 && control === 'open' ? null : 'risk_restricted';
    if (control !== 'reduce_only' && stage < 30) return null;
    return reviewed.canReduceRisk ? null : 'risk_restricted';
  } catch (error) {
    if (error instanceof RangeError) return 'risk_unconfirmed';
    throw error;
  }
}

function refreshedSignal(
  plan: ExecutionPlan,
  initial: NonNullable<ReturnType<typeof signals>>,
  check: ExecutionCheck,
  listingId: string,
) {
  const { session, asOf, prices, quotes, conditions } = check;
  const calendar = [
    session,
    ...(plan.day.calendar ?? []).filter((row) => row.source.date !== initial.date),
  ];
  const current = signals({
    ...plan,
    asOf,
    day: { ...plan.day, calendar, prices, quotes, conditions },
  });
  const signal = current?.decisions.find((row) => row.listingId === listingId);
  const original = initial.decisions.find((row) => row.listingId === listingId);
  const symbol = listingId.split(':')[1];
  const execution = current?.listings.find((row) => row.symbol === symbol)?.execution;
  if (
    !current?.session ||
    signal?.hold ||
    !signal?.signalDate ||
    !signal.referenceClose ||
    !execution ||
    signal.signal !== original?.signal ||
    signal.signalDate !== original.signalDate ||
    signal.referenceClose !== original.referenceClose ||
    session.retrievedAt !== asOf ||
    execution.conditions.availableAt !== asOf ||
    check.strategyVersion !== plan.strategy.version
  )
    return signal?.hold ?? 'execution_unconfirmed';
  if (
    signal.signal === 'entry' &&
    (!validTime(plan.scanCompletedAt) ||
      laterThan(plan.scanCompletedAt, current.session.startTime, -3600))
  )
    return 'scan_unconfirmed';
  return {
    symbol,
    execution,
    signal: signal.signal,
    signalDate: signal.signalDate,
    referenceClose: signal.referenceClose,
  };
}

export async function executeTradingSession(
  input: ExecutionPlan,
  owner: ExecutionOwner,
  adoptedVersion?: string,
): Promise<ExecutionResult[]> {
  const plan = structuredClone(input);
  const initial = signals(plan);
  if (!initial?.session) return [{ status: 'held', reason: 'session_unconfirmed' }];
  const { scope, strategy } = plan;
  const afterValidation = adoptedVersion === strategy.version && initial.date > strategy.through;
  const reasons = initial.reasons.filter(
    (reason) => !afterValidation || reason !== 'OUTSIDE_VALIDATION',
  );
  if (
    scope.strategyVersion !== strategy.version ||
    reasons.includes('OUTSIDE_VALIDATION') ||
    reasons.includes('RESEARCH_BAR_REUSED') ||
    strategy.research.some(
      ({ from, through }) => initial.date >= from && initial.date <= through,
    ) ||
    reasons.includes('FRAME_UNCONFIRMED')
  )
    return [{ status: 'held', reason: 'signal_unconfirmed' }];
  const now = owner.now();
  if (
    !insideOrderWindow(now, initial.session) ||
    !insideOrderWindow(plan.asOf, initial.session) ||
    laterThan(plan.asOf, now)
  )
    return [{ status: 'held', reason: 'outside_window' }];
  const { scanCompletedAt } = plan;
  const threeMarkets = strategy.universe === 'us_three_market_common_120';
  const saleOnly = new Set(
    initial.listings
      .filter((row) => threeMarkets && row.market === 'US_ETC')
      .map((row) => row.symbol),
  );
  const scanReady =
    validTime(scanCompletedAt) &&
    !laterThan(scanCompletedAt, initial.session.startTime, -3600) &&
    plan.day.listing?.markets.every(
      (m) => validTime(m.retrievedAt) && !laterThan(m.retrievedAt, scanCompletedAt),
    ) === true &&
    plan.day.candlePages?.every(
      ({ batch }) =>
        (validTime(batch.retrievedAt) && !laterThan(batch.retrievedAt, scanCompletedAt)) ||
        (threeMarkets &&
          batch.data.length > 0 &&
          batch.data.every((row) => typeof row.symbol === 'string' && saleOnly.has(row.symbol))),
    ) === true &&
    (isCommonShareUniverse(strategy.universe) ||
      !(plan.day.etfEvidence ?? []).some(
        (row) =>
          validTime(row.observedAt) &&
          laterThan(row.observedAt, scanCompletedAt) &&
          !laterThan(row.observedAt, plan.asOf) &&
          initial.listings.some(
            (item) =>
              (item.eligibility.eligible ||
                (strategy.relativeMomentum && item.eligibility.reason === 'INELIGIBLE_ETF')) &&
              item.symbol === row.symbol &&
              item.market === row.market &&
              item.isinCode === row.isinCode,
          ),
      )) &&
    initial.listings.every(
      (listing) =>
        saleOnly.has(listing.symbol) ||
        listing.bars.every(
          (bar) => validTime(bar.availableAt) && !laterThan(bar.availableAt, scanCompletedAt),
        ),
    );
  const sessionKey = JSON.stringify([scope.accountId, initial.date]);
  try {
    if (
      owner.claimSession(
        sessionKey,
        scanReady &&
          reasons.length === 0 &&
          initial.decisions.some(({ signal }) => signal !== 'excluded' && signal !== 'unavailable'),
      ) !== true
    )
      return [{ status: 'held', reason: 'session_claimed' }];
  } catch {
    return [{ status: 'held', reason: 'record_failed' }];
  }
  const results: ExecutionResult[] = [];
  const accepted = new Map<string, Order>();
  const active: SessionRisk = { stage: 0 };
  let allocationDisputed = false;
  let unresolved = false;
  let lastTime = now;
  let sentAt: string | undefined;
  for (const decision of initial.decisions) {
    if (decision.hold || decision.signal === 'unavailable')
      results.push({
        listingId: decision.listingId,
        status: 'held',
        reason: decision.hold ?? decision.reason,
      });
  }
  for (const listingId of [
    ...initial.sellListingIds,
    ...initial.buySignals.map((row) => row.listingId),
  ]) {
    if (allocationDisputed) {
      results.push({ listingId, status: 'held', reason: 'allocation_unconfirmed' });
      continue;
    }
    if (!scanReady && initial.buySignals.some((row) => row.listingId === listingId)) {
      results.push({ listingId, status: 'held', reason: 'scan_unconfirmed' });
      continue;
    }
    let check: ExecutionCheck;
    try {
      const current = await owner.refresh(listingId);
      if ('hold' in current)
        return [...results, { listingId, status: 'held', reason: current.hold }];
      check = current;
    } catch {
      results.push({ listingId, status: 'held', reason: 'refresh_failed' });
      continue;
    }
    const { asOf, session } = check;
    if (
      !validTime(asOf) ||
      usDate.format(new Date(asOf)) !== initial.date ||
      laterThan(lastTime, asOf) ||
      !session ||
      owner.now() !== asOf
    ) {
      results.push({ listingId, status: 'held', reason: 'time_unconfirmed' });
      break;
    }
    lastTime = asOf;
    if (sentAt && laterThan(sentAt, asOf, -1)) {
      results.push({ listingId, status: 'held', reason: 'request_limit' });
      continue;
    }
    const current = refreshedSignal(plan, initial, check, listingId);
    if (typeof current === 'string') {
      results.push({ listingId, status: 'held', reason: current });
      continue;
    }
    const { execution, symbol, signal, signalDate, referenceClose } = current;
    const account = reconcileTradingAccount(
      { accountId: scope.accountId, asOf: check.asOf, snapshot: check.snapshot },
      initial.buySignals.filter((row) => row.listingId === listingId),
      BigInt(strategy.feeBps),
    );
    if (!account.allocation || account.summary.blockedReason) {
      results.push({
        listingId,
        status: 'held',
        reason: account.summary.blockedReason ?? 'account_unconfirmed',
      });
      continue;
    }
    const matches = check.snapshot.stocks.data.filter(
      (row) => row.symbol.toUpperCase() === symbol.toUpperCase(),
    );
    const [stock] = matches;
    if (
      matches.length !== 1 ||
      [stock.market, stock.symbol, stock.isinCode].filter(Boolean).join(':') !== listingId ||
      (stock.currency !== undefined && stock.currency !== 'USD')
    ) {
      results.push({ listingId, status: 'held', reason: 'listing_unknown' });
      continue;
    }
    if (
      account.summary.orders.some((row) => row.listingId === listingId && row.remaining !== '0')
    ) {
      results.push({ listingId, status: 'held', reason: 'order_conflict' });
      continue;
    }
    const allocation = account.allocation.allocations[0];
    const position = account.summary.positions.find((row) => row.listingId === listingId);
    const sell = signal === 'exit';
    const quantity = position?.sellable;
    if (!sell && account.allocation.excluded[0]?.reason === 'allocation_unconfirmed')
      allocationDisputed = true;
    if (sell ? !quantity || quantity === '0' : !allocation) {
      results.push({
        listingId,
        status: 'held',
        reason: account.allocation.excluded[0]?.reason ?? 'no_authority',
      });
      continue;
    }
    const clientOrderId = createHash('sha256')
      .update(JSON.stringify([sessionKey, listingId, signal]))
      .digest('hex')
      .slice(0, 36);
    const order: Order = {
      market: 'US',
      currency: 'USD',
      symbol,
      orderType: 'MARKET',
      clientOrderId,
      now: check.asOf,
      session: { opensAt: execution.session.startTime, closesAt: execution.session.endTime },
      ...(sell && quantity
        ? { side: 'SELL', quantity }
        : { side: 'BUY', orderAmount: usd(allocation.amountUsdCents) }),
    };
    unresolved ||= !accountedFor(check.snapshot, accepted, owner.reconciledEnd);
    if (unresolved && check.control !== 'reduce_only') {
      results.push({ listingId, status: 'held', reason: 'reconciliation_required' });
      continue;
    }
    const reason =
      orderHold(check, order, execution.conditions.orderableUntil) ??
      riskHold(active, plan, check, listingId, order, account.allocation.equityKrwE4);
    if (reason) {
      results.push({ listingId, status: 'held', reason });
      continue;
    }
    const attempt = {
      sessionKey,
      strategyVersion: strategy.version,
      signalDate,
      referenceClose,
      priceTime: execution.price.sourceTime,
      quoteTime: execution.quote.sourceTime,
      orderableUntil: execution.conditions.orderableUntil,
      listingId,
      feeUsdCents: allocation?.feeUsdCents.toString(),
      order,
    };
    try {
      if (owner.recordAttempt(structuredClone(attempt)) !== true)
        return [...results, { listingId, status: 'held', reason: 'record_failed' }];
      if (owner.authorize(structuredClone(attempt)) !== true || owner.now() !== asOf)
        return [...results, { listingId, status: 'held', reason: 'dispatch_blocked' }];
    } catch {
      return [...results, { listingId, status: 'held', reason: 'dispatch_blocked' }];
    }
    let receipt: Receipt;
    sentAt = asOf;
    try {
      receipt = await owner.submit(order);
    } catch {
      receipt = { status: 'acceptance_unknown' };
    }
    if (receipt.status === 'accepted') accepted.set(receipt.orderId, order);
    if (receipt.status === 'acceptance_unknown') unresolved = true;
    results.push({ listingId, ...receipt });
  }
  return results;
}
