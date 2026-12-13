import { isDeepStrictEqual } from 'node:util';
import {
  compareNonnegativeDecimals,
  laterThan,
  nonnegativeDecimal,
  validTime,
} from './toss-values.ts';
import { reconcileTradingAccount, type TradingAccountSnapshot } from './trading-account.ts';
import type { TradingOwnerRecord } from './trading-order-owner.ts';

function equalAmount(value: unknown, expected: string) {
  return nonnegativeDecimal(value) && compareNonnegativeDecimals(value, expected) === 0;
}

function cents(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(2, '0').slice(0, 2));
}

function balances(state: TradingOwnerRecord, snapshot: TradingAccountSnapshot, asOf: string) {
  const accountId = state.journal.accountId;
  const { allocation, summary } = reconcileTradingAccount({ accountId, asOf, snapshot }, [], 0n);
  if (!allocation || summary.blockedReason) return null;
  const ids = new Set<string>();
  let power = cents(snapshot.usdPower.data[0].cashBuyingPower);
  for (const { receipt, order, listingId, feeUsdCents } of state.attempts) {
    if (receipt.status !== 'accepted') continue;
    const { orderId } = receipt;
    if (ids.has(orderId)) return null;
    ids.add(orderId);
    const row = snapshot.orders.data.find((o) => o.orderId === orderId);
    const stock = snapshot.stocks.data.find((s) => s.symbol === order.symbol);
    if (
      !row ||
      !stock ||
      [stock.market, stock.symbol, stock.isinCode].filter(Boolean).join(':') !== listingId ||
      row.symbol !== order.symbol ||
      row.side !== order.side ||
      row.currency !== 'USD' ||
      row.status !== 'PENDING' ||
      !equalAmount(row.execution.filledQuantity, '0') ||
      !equalAmount(row.execution.filledAmount ?? '0', '0')
    )
      return null;
    if (order.side === 'SELL') {
      if (!equalAmount(row.quantity, order.quantity)) return null;
    } else {
      if (
        !equalAmount(row.orderAmount, order.orderAmount) ||
        !row.buyHold ||
        String(cents(row.buyHold.fee)) !== feeUsdCents
      )
        return null;
      if (row.buyHold.deductedFromAvailable)
        power += cents(order.orderAmount) + cents(row.buyHold.fee);
    }
  }
  return {
    equity: allocation.equityKrwE4,
    cash: summary.cash.map((row) => ({
      currency: row.currency,
      total: row.total,
      available: row.currency === 'USD' ? String(power) : row.available,
    })),
    holdings: summary.positions
      .map(({ listingId, quantity }) => ({ listingId, quantity }))
      .sort((a, b) => a.listingId.localeCompare(b.listingId)),
    lots: snapshot.lots.data,
    approvals: snapshot.approvals.data,
    otherOrders: snapshot.orders.data.filter((row) => !ids.has(row.orderId)),
    conditions: snapshot.conditions.data,
  };
}

export type OwnerBalances = Omit<NonNullable<ReturnType<typeof balances>>, 'equity'>;

export function reconcileOwnerRecord(
  state: TradingOwnerRecord,
  snapshot: TradingAccountSnapshot,
  asOf: string,
) {
  state.mismatch = true;
  if (!validTime(asOf) || (state.asOf && laterThan(state.asOf, asOf))) return;
  state.asOf = asOf;
  const current = balances(state, snapshot, asOf);
  if (!current) return;
  const { equity, ...book } = current;
  if (state.balances && !isDeepStrictEqual(state.balances, book)) return;
  state.balances = structuredClone(book);
  state.mismatch = false;
  return equity;
}
