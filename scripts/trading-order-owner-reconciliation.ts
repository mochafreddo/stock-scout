import { isDeepStrictEqual } from 'node:util';
import { laterThan, validTime } from './toss-values.ts';
import {
  AccountHold,
  displayAccountUnits as display,
  reconcileTradingAccount,
  type TradingAccountSnapshot,
  accountUnits as units,
} from './trading-account.ts';
import type { TradingOwnerRecord } from './trading-order-owner.ts';

type Attempt = TradingOwnerRecord['attempts'][number];
type Row = TradingAccountSnapshot['orders']['data'][number];
export type OrderProgress = {
  status: string;
  filledQuantity: string;
  filledUsdCents: string;
  feeUsdCents: string;
  reservedUsdCents?: string;
  reservedQuantity?: string;
};

export function confirmedEnd(status: string) {
  return status === 'FILLED' || status === 'CANCELED' || status === 'REJECTED';
}

function progress(attempt: Attempt, row: Row) {
  const { order, progress: prior } = attempt;
  if (row.symbol !== order.symbol || row.side !== order.side || row.currency !== 'USD') return null;
  if (
    !row.execution ||
    row.orderType !== order.orderType ||
    (row.clientOrderId !== undefined && row.clientOrderId !== order.clientOrderId)
  )
    return null;
  const terminal = confirmedEnd(row.status);
  const { filledQuantity, filledAmount, commission, tax } = row.execution;
  const quantity = units(filledQuantity, 6);
  if ((terminal || quantity) && (filledAmount == null || commission == null || tax == null))
    return null;
  const amount = units(filledAmount ?? '0', 2);
  const fee = units(commission ?? '0', 2) + units(tax ?? '0', 2);
  const shares = quantity - units(prior?.filledQuantity ?? '0', 6);
  const principal = amount - BigInt(prior?.filledUsdCents ?? '0');
  const cost = fee - BigInt(prior?.feeUsdCents ?? '0');
  if (
    shares < 0n ||
    principal < 0n ||
    cost < 0n ||
    (shares === 0n) !== (principal === 0n) ||
    (!quantity && fee)
  )
    return null;
  if (row.status === 'REJECTED' && quantity) return null;
  const next: OrderProgress = {
    status: row.status,
    filledQuantity: display(quantity, 6),
    filledUsdCents: String(amount),
    feeUsdCents: String(fee),
  };
  if (order.side === 'SELL') {
    const total = units(order.quantity, 6);
    if (
      units(row.quantity, 6) !== total ||
      quantity > total ||
      (row.status === 'FILLED') !== (quantity === total)
    )
      return null;
    next.reservedQuantity = terminal ? '0' : display(total - quantity, 6);
    return { next, shares, cash: principal - cost, deducted: 0n };
  }
  const hold = row.buyHold;
  const total = units(order.orderAmount, 2);
  if (units(row.orderAmount ?? '', 2) !== total || amount > total || units(row.quantity, 6) !== 0n)
    return null;
  if (terminal) {
    if (
      (row.status === 'FILLED') !== (amount === total) ||
      (hold && (units(hold.remainingPrincipal ?? '0', 2) || units(hold.fee, 2)))
    )
      return null;
    next.reservedUsdCents = '0';
    return { next, shares, cash: -principal - cost, deducted: 0n };
  }
  if (!hold) return null;
  const unpaid = units(hold.fee, 2);
  if (String(unpaid + fee) !== attempt.feeUsdCents) return null;
  const reserve = total - amount + unpaid;
  next.reservedUsdCents = String(reserve);
  return {
    next,
    shares,
    cash: -principal - cost,
    deducted: hold.deductedFromAvailable ? reserve : 0n,
  };
}

function dispose(
  book: OwnerBalances,
  snapshot: TradingAccountSnapshot,
  listingId: string,
  shares: bigint,
) {
  for (const lot of book.lots) {
    if (lot.listingId !== listingId) continue;
    const observed = snapshot.lots.data.find((item) => item.lotId === lot.lotId);
    if (!observed) return false;
    const disposed = units(observed.disposed, 6);
    const change = disposed - units(lot.disposed, 6);
    if (!change) continue;
    if (change < 0n || lot.origin === 'unknown') return false;
    if (lot.origin === 'manual') {
      const approval = book.approvals.find(
        (item) => item.lotId === lot.lotId && item.listingId === listingId,
      );
      if (!approval || units(approval.quantity, 6) < disposed) return false;
    }
    shares -= change;
    lot.disposed = observed.disposed;
  }
  return shares === 0n;
}

function balances(state: TradingOwnerRecord, snapshot: TradingAccountSnapshot, asOf: string) {
  const accountId = state.journal.accountId;
  const { allocation, summary } = reconcileTradingAccount({ accountId, asOf, snapshot }, [], 0n);
  if (!allocation || summary.blockedReason) return null;
  const details = new Map<string, Row>();
  for (const detail of snapshot.orderDetails ?? []) {
    const row = detail.data;
    if (
      detail.accountId !== accountId ||
      detail.asOf !== asOf ||
      detail.status !== 'success' ||
      detail.omissions?.length ||
      detail.page?.hasNext ||
      !row ||
      !confirmedEnd(row.status) ||
      (row.cancellable !== undefined && row.cancellable !== false) ||
      detail.source?.endpoint !== `/api/v1/orders/${encodeURIComponent(row.orderId)}` ||
      detail.source.status != null ||
      details.has(row.orderId)
    )
      return null;
    details.set(row.orderId, row);
  }
  const ids = new Set<string>();
  const expected = structuredClone(state.balances);
  const updates = new Map<Attempt, OrderProgress>();
  let cashChange = 0n;
  let power = units(snapshot.usdPower.data[0].cashBuyingPower, 2);
  for (const attempt of state.attempts) {
    const { receipt, order, listingId } = attempt;
    if (receipt.status !== 'accepted') continue;
    const { orderId } = receipt;
    if (!expected || ids.has(orderId)) return null;
    ids.add(orderId);
    const open = snapshot.orders.data.find((o) => o.orderId === orderId);
    const detail = details.get(orderId);
    details.delete(orderId);
    if (open && (detail || confirmedEnd(open.status))) return null;
    const row = open ?? detail;
    const ended = attempt.progress && confirmedEnd(attempt.progress.status);
    if (ended && !row) continue;
    const stocks = snapshot.stocks.data.filter((s) => s.symbol === order.symbol);
    const [stock] = stocks;
    if (
      !row ||
      stocks.length !== 1 ||
      (stock.currency !== undefined && stock.currency !== 'USD') ||
      [stock.market, stock.symbol, stock.isinCode].filter(Boolean).join(':') !== listingId
    )
      return null;
    const delta = progress(attempt, row);
    if (!delta || (ended && !isDeepStrictEqual(delta.next, attempt.progress))) return null;
    updates.set(attempt, delta.next);
    power += delta.deducted;
    cashChange += delta.cash;
    if (!delta.shares) continue;
    let holding = expected.holdings.find((item) => item.listingId === listingId);
    if (order.side === 'SELL') {
      if (!holding || !dispose(expected, snapshot, listingId, delta.shares)) return null;
      const remaining = units(holding.quantity, 6) - delta.shares;
      if (remaining < 0n) return null;
      if (remaining === 0n) expected.holdings.splice(expected.holdings.indexOf(holding), 1);
      else holding.quantity = display(remaining, 6);
      continue;
    }
    if (!holding) {
      holding = { listingId, quantity: '0' };
      expected.holdings.push(holding);
    }
    holding.quantity = display(units(holding.quantity, 6) + delta.shares, 6);
    const lot = expected.lots.find((item) => item.lotId === orderId);
    if (attempt.progress && units(attempt.progress.filledQuantity, 6)) {
      if (!lot) return null;
      lot.quantity = delta.next.filledQuantity;
    } else {
      if (lot) return null;
      expected.lots.push({
        listingId,
        lotId: orderId,
        origin: 'automatic',
        quantity: delta.next.filledQuantity,
        disposed: '0',
      });
    }
  }
  if (details.size) return null;
  const book = {
    cash: summary.cash.map((row) => ({
      currency: row.currency,
      total: row.total,
      available: row.currency === 'USD' ? String(power) : row.available,
    })),
    holdings: summary.positions.map(({ listingId, quantity }) => ({ listingId, quantity })),
    lots: snapshot.lots.data,
    approvals: snapshot.approvals.data,
    otherOrders: snapshot.orders.data.filter((row) => !ids.has(row.orderId)),
    conditions: snapshot.conditions.data,
  };
  for (const current of [book, expected]) {
    current?.holdings.sort((a, b) => a.listingId.localeCompare(b.listingId));
  }
  if (expected) {
    const usd = expected.cash[1];
    usd.total = display(units(usd.total, 2) + cashChange, 2);
    usd.available = String(BigInt(usd.available) + cashChange);
    const byLotId = (item: OwnerBalances) => new Map(item.lots.map((lot) => [lot.lotId, lot]));
    if (
      !isDeepStrictEqual({ ...expected, lots: byLotId(expected) }, { ...book, lots: byLotId(book) })
    )
      return null;
  }
  return { book, updates, equity: allocation.equityKrwE4 };
}

export type OwnerBalances = {
  cash: { currency: string; total: string; available: string }[];
  holdings: { listingId: string; quantity: string }[];
  lots: TradingAccountSnapshot['lots']['data'];
  approvals: TradingAccountSnapshot['approvals']['data'];
  otherOrders: Row[];
  conditions: TradingAccountSnapshot['conditions']['data'];
};

export function reconcileOwnerRecord(
  state: TradingOwnerRecord,
  snapshot: TradingAccountSnapshot,
  asOf: string,
) {
  state.mismatch = true;
  if (!validTime(asOf) || (state.asOf && laterThan(state.asOf, asOf))) return;
  state.asOf = asOf;
  try {
    const current = balances(state, snapshot, asOf);
    if (!current) return;
    for (const [attempt, next] of current.updates) attempt.progress = next;
    state.balances = structuredClone(current.book);
    state.mismatch = false;
    return current.equity;
  } catch (error) {
    if (!(error instanceof AccountHold)) throw error;
  }
}
