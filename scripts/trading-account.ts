import { isinPattern, usMarkets } from './toss-stock.ts';
import {
  laterThan,
  nonblankText,
  nonnegativeDecimal,
  symbolPattern,
  validTime,
} from './toss-values.ts';
import { allocatePortfolio, type BuySignal, type PortfolioAccount } from './trading-portfolio.ts';

type Currency = 'KRW' | 'USD';
type Observation<T> = {
  accountId: string;
  asOf: string;
  status: 'success' | 'partial' | 'error';
  data: T;
  proof?: {
    field: AccountField;
    accountId: string;
    effectiveAt: string;
    reference: string;
    complete: boolean;
  };
  omissions?: unknown[];
  page?: { hasNext: boolean };
  source?: {
    provider?: string;
    currency?: string;
    endpoint: string;
    status?: string;
    symbol?: string;
    from?: string;
    to?: string;
  };
};
type Power = { currency: Currency; cashBuyingPower: string };
type Stock = { symbol: string; market: string; currency?: Currency; isinCode?: string | null };
type Holding = {
  symbol: string;
  marketCountry: string;
  currency: Currency;
  quantity: string;
  marketValue: { amount: string };
};
type Lot = {
  lotId: string;
  listingId: string;
  origin: 'automatic' | 'manual' | 'unknown';
  quantity: string;
  disposed: string;
};
type Approval = { lotId: string; listingId: string; quantity: string };
type Side = 'BUY' | 'SELL';
type BuyHold = { remainingPrincipal?: string; fee: string; deductedFromAvailable: boolean };
type Order = {
  orderId: string;
  cancellable?: boolean;
  orderType?: string;
  clientOrderId?: string;
  symbol: string;
  currency: Currency;
  side: Side;
  status: string;
  quantity: string;
  execution: {
    filledQuantity: string;
    filledAmount?: string | null;
    commission?: string | null;
    tax?: string | null;
  };
  orderAmount?: string | null;
  buyHold?: BuyHold;
};
type Condition = {
  conditionalOrderId: string;
  symbol: string;
  market: string;
  type: string;
  status: string;
  quantity: string;
  first: { status: string; orderSide: Side; triggeredOrderId?: string | null };
  second?: unknown;
  buyHold?: BuyHold;
};

export type TradingAccountSnapshot = {
  source: 'synthetic' | 'live';
  verificationApproval?: {
    purpose: 'read_only_reconciliation';
    accountId: string;
    asOf: string;
    approvedAt: string;
    reference: string;
    fields: readonly AccountField[];
  };
  cash: Observation<Record<Currency, string>>;
  exchange: Observation<string>;
  krwPower: Observation<Power[]>;
  usdPower: Observation<Power[]>;
  stocks: Observation<Stock[]>;
  holdings: Observation<{ items: Holding[] }[]>;
  orders: Observation<Order[]>;
  orderDetails?: Observation<Order>[];
  conditions: Observation<Condition[]>;
  lots: Observation<Lot[]>;
  approvals: Observation<Approval[]>;
};

class AccountHold extends Error {
  missing?: AccountField[];
}

function units(value: string, scale: number) {
  if (!nonnegativeDecimal(value)) throw new AccountHold('invalid_amount');
  const [whole, fraction = ''] = value.split('.');
  if (/[1-9]/.test(fraction.slice(scale))) throw new AccountHold('invalid_precision');
  return BigInt(whole + fraction.slice(0, scale).padEnd(scale, '0'));
}

function display(value: bigint, scale: number): string {
  if (value < 0n) return `-${display(-value, scale)}`;
  if (!scale) return String(value);
  const digits = String(value).padStart(scale + 1, '0');
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/, '');
}

export { AccountHold, display as displayAccountUnits, units as accountUnits };

type AccountInput = { accountId: string; asOf: string; snapshot: TradingAccountSnapshot };

function reconcileOrders(
  snapshot: TradingAccountSnapshot,
  listing: (symbol: string, currency: Currency) => string,
) {
  const ordinary = new Map<string, Order>();
  const linked = new Set<string>();
  const conditions = new Set<string>();
  const watching: { row: Condition; listingId: string; currency: Currency }[] = [];
  const reservations: PortfolioAccount['reservations'][number][] = [];
  const triggeredConditions: PortfolioAccount['triggeredConditions'][number][] = [];
  const reserved = new Map<string, bigint>();
  const orders: {
    listingId: string;
    kind: string;
    side: Side;
    remaining: string;
    currency?: Currency;
  }[] = [];
  function reserveBuy(listingId: string, currency: Currency, row: Order | Condition) {
    const order = 'orderId' in row ? row : null;
    const hold = row.buyHold;
    const scale = currency === 'USD' ? 2 : 0;
    const filled = order?.status === 'FILLED';
    let value = 0n;
    if (filled) {
      if (hold?.remainingPrincipal != null && units(hold.remainingPrincipal, scale) !== 0n)
        throw new AccountHold('invalid_order');
    } else {
      if (!hold || typeof hold.deductedFromAvailable !== 'boolean')
        throw new AccountHold('missing_buy_hold');
      if (order?.orderAmount != null) {
        const spent =
          order.execution.filledAmount ??
          (units(order.execution.filledQuantity, 6) === 0n ? '0' : null);
        if (spent === null) throw new AccountHold('missing_buy_hold');
        value = units(order.orderAmount, scale) - units(spent, scale);
        if (hold.remainingPrincipal != null && units(hold.remainingPrincipal, scale) !== value)
          throw new AccountHold('invalid_order');
      } else {
        if (hold.remainingPrincipal == null) throw new AccountHold('missing_buy_hold');
        value = units(hold.remainingPrincipal, scale);
      }
      if (value <= 0n) throw new AccountHold('invalid_order');
    }
    const kind = order ? 'order' : 'condition';
    const id = 'orderId' in row ? row.orderId : row.conditionalOrderId;
    reservations.push({
      kind,
      id,
      listingId,
      currency,
      value,
      fee: hold ? units(hold.fee, scale) : 0n,
      deductedFromAvailable: hold?.deductedFromAvailable ?? false,
    });
    orders.push({
      listingId,
      kind: order && linked.has(id) ? 'triggered' : kind,
      side: 'BUY',
      remaining: display(value, scale),
      currency,
    });
  }
  function reserveSell(listingId: string, kind: string, remaining: bigint) {
    reserved.set(listingId, (reserved.get(listingId) ?? 0n) + remaining);
    orders.push({ listingId, kind, side: 'SELL', remaining: display(remaining, 6) });
  }
  for (const row of snapshot.orders.data) {
    if (!nonblankText(row.orderId) || ordinary.has(row.orderId))
      throw new AccountHold('invalid_order');
    ordinary.set(row.orderId, row);
  }
  for (const row of snapshot.conditions.data) {
    const id = row.conditionalOrderId;
    if (
      !nonblankText(id) ||
      conditions.has(id) ||
      row.type !== 'SINGLE' ||
      row.second != null ||
      !row.first ||
      (row.market !== 'KR' && row.market !== 'US')
    )
      throw new AccountHold('unresolved_condition');
    conditions.add(id);
    const currency = row.market === 'US' ? 'USD' : 'KRW';
    const listingId = listing(row.symbol, currency);
    const { orderSide, triggeredOrderId } = row.first;
    if (row.status === 'ORDERED' || row.status === 'COMPLETED') {
      const order = triggeredOrderId && ordinary.get(triggeredOrderId);
      if (
        !['ORDERED', 'COMPLETED'].includes(row.first.status) ||
        !order ||
        order.symbol !== row.symbol ||
        order.currency !== currency ||
        order.side !== orderSide ||
        linked.has(order.orderId)
      )
        throw new AccountHold('unresolved_condition');
      if (units(row.quantity, 6) !== units(order.quantity, 6))
        throw new AccountHold('unresolved_condition');
      linked.add(order.orderId);
      if (orderSide === 'BUY')
        triggeredConditions.push({ conditionId: id, orderId: order.orderId, listingId });
      continue;
    }
    if (
      triggeredOrderId != null ||
      row.status !== 'WATCHING' ||
      row.first.status !== 'WATCHING' ||
      !['SELL', 'BUY'].includes(orderSide)
    )
      throw new AccountHold('unresolved_condition');
    watching.push({ row, listingId, currency });
  }
  for (const row of ordinary.values()) {
    const listingId = listing(row.symbol, row.currency);
    if (!['PENDING', 'PARTIAL_FILLED', 'PENDING_CANCEL', 'FILLED'].includes(row.status))
      throw new AccountHold('invalid_order');
    const quantity = units(row.quantity, 6);
    const filled = units(row.execution?.filledQuantity, 6);
    if (
      (row.status === 'PENDING' && filled > 0n) ||
      (row.status === 'PARTIAL_FILLED' && filled === 0n) ||
      (quantity > 0n &&
        (filled > quantity || (row.status === 'FILLED') !== (quantity === filled))) ||
      (quantity === 0n && (row.side !== 'BUY' || row.orderAmount == null))
    )
      throw new AccountHold('invalid_order');
    if (row.side === 'BUY') {
      reserveBuy(listingId, row.currency, row);
      continue;
    }
    if (row.side !== 'SELL') throw new AccountHold('invalid_order');
    reserveSell(listingId, linked.has(row.orderId) ? 'triggered' : 'order', quantity - filled);
  }
  for (const { row, currency, listingId } of watching) {
    if (row.first.orderSide === 'BUY') reserveBuy(listingId, currency, row);
    else reserveSell(listingId, 'condition', units(row.quantity, 6));
  }
  return { orders, reserved, reservations, triggeredConditions };
}

function sellAuthority(snapshot: TradingAccountSnapshot) {
  const approvals = new Map<string, Approval>();
  for (const row of snapshot.approvals.data) {
    if (!nonblankText(row.lotId) || approvals.has(row.lotId))
      throw new AccountHold('invalid_approval');
    approvals.set(row.lotId, row);
  }
  const seen = new Set<string>();
  const totals = new Map<
    string,
    { automatic: bigint; manual: bigint; approvedManual: bigint; unknown: bigint }
  >();
  for (const lot of snapshot.lots.data) {
    const quantity = units(lot.quantity, 6);
    const disposed = units(lot.disposed, 6);
    if (!nonblankText(lot.lotId) || seen.has(lot.lotId) || disposed > quantity)
      throw new AccountHold('invalid_lot');
    seen.add(lot.lotId);
    const total = totals.get(lot.listingId) ?? {
      automatic: 0n,
      manual: 0n,
      approvedManual: 0n,
      unknown: 0n,
    };
    const remaining = quantity - disposed;
    if (lot.origin === 'automatic') total.automatic += remaining;
    else if (lot.origin === 'manual') {
      total.manual += remaining;
      const approval = approvals.get(lot.lotId);
      if (approval?.listingId === lot.listingId) {
        const granted = units(approval.quantity, 6);
        if (granted > quantity) throw new AccountHold('invalid_approval');
        if (granted > disposed) total.approvedManual += granted - disposed;
      }
    } else total.unknown += remaining;
    totals.set(lot.listingId, total);
  }
  return (listingId: string, quantity: bigint, reserved: bigint) => {
    const total = totals.get(listingId);
    const matched = total && total.automatic + total.manual + total.unknown === quantity;
    const { automatic, manual, approvedManual } = matched
      ? total
      : { automatic: 0n, manual: 0n, approvedManual: 0n };
    const free = automatic + approvedManual - reserved;
    return {
      automatic: display(automatic, 6),
      manual: display(manual, 6),
      approvedManual: display(approvedManual, 6),
      unattributed: display(quantity - automatic - manual, 6),
      reserved: display(reserved, 6),
      sellable: display(free > 0n ? free : 0n, 6),
    };
  };
}

const accountFields = [
  'cash',
  'exchange',
  'krwPower',
  'usdPower',
  'stocks',
  'holdings',
  'orders',
  'conditions',
  'lots',
  'approvals',
] as const;

type AccountField = (typeof accountFields)[number];

function verificationStatus({ accountId, asOf, snapshot }: AccountInput) {
  const approval = snapshot.verificationApproval;
  const approvalMatched =
    approval?.purpose === 'read_only_reconciliation' &&
    approval.accountId === accountId &&
    approval.asOf === asOf &&
    nonblankText(approval.reference) &&
    validTime(approval.approvedAt) &&
    !laterThan(approval.approvedAt, asOf) &&
    Array.isArray(approval.fields) &&
    approval.fields.length === accountFields.length &&
    accountFields.every((field) => approval.fields.includes(field));
  const unconfirmed = accountFields.filter((field) => {
    const proof = snapshot[field].proof;
    return (
      proof?.field !== field ||
      proof.accountId !== accountId ||
      proof.effectiveAt !== asOf ||
      proof.complete !== true ||
      !nonblankText(proof.reference)
    );
  });
  return { liveVerified: false, approvalMatched, unconfirmed } as const;
}

export function reconcileTradingAccount(
  input: AccountInput,
  signals: readonly BuySignal[],
  feeBps: bigint,
) {
  try {
    return reconcile(input, signals, feeBps);
  } catch (error) {
    if (!(error instanceof AccountHold)) throw error;
    const summary = {
      blockedReason: error.message,
      ...(error.missing && { missing: error.missing }),
    };
    return { summary, allocation: null };
  }
}

function reconcile(input: AccountInput, signals: readonly BuySignal[], feeBps: bigint) {
  const { accountId, asOf, snapshot } = input;
  if (snapshot.source !== 'synthetic') throw new AccountHold('live_unverified');
  if (!nonblankText(accountId)) throw new AccountHold('account_mismatch');
  if (!validTime(asOf)) throw new AccountHold('time_mismatch');
  let missingAmount = false;
  const missing = accountFields.filter((key) => {
    const observation = snapshot[key];
    if (!observation) return true;
    if (observation.accountId !== accountId) throw new AccountHold('account_mismatch');
    if (observation.asOf !== asOf) throw new AccountHold('time_mismatch');
    const { source, data } = observation;
    if (
      observation.status !== 'success' ||
      data == null ||
      observation.omissions?.length ||
      (observation.page && observation.page.hasNext !== false) ||
      (key !== 'cash' && key !== 'exchange' && !Array.isArray(data)) ||
      (source?.provider != null && source.provider !== 'tossinvest')
    )
      return true;
    if (key === 'krwPower' || key === 'usdPower') {
      const currency = key === 'krwPower' ? 'KRW' : 'USD';
      const rows = snapshot[key].data;
      if (
        rows.length !== 1 ||
        rows[0]?.currency !== currency ||
        (source && (source.endpoint !== '/api/v1/buying-power' || source.currency !== currency))
      )
        return true;
      if (rows[0].cashBuyingPower == null) {
        missingAmount = true;
        return true;
      }
      return false;
    }
    if (key === 'holdings') {
      const rows = snapshot.holdings.data;
      return (
        rows.length !== 1 ||
        !Array.isArray(rows[0]?.items) ||
        (!!source && (source.endpoint !== '/api/v1/holdings' || source.symbol != null))
      );
    }
    if (key === 'orders' || key === 'conditions') {
      const endpoint = key === 'orders' ? '/api/v1/orders' : '/api/v1/conditional-orders';
      return (
        !!source &&
        (source.endpoint !== endpoint ||
          (key === 'conditions' && !observation.page) ||
          source.status !== 'OPEN' ||
          source.symbol != null ||
          source.from != null ||
          source.to != null)
      );
    }
    if (key === 'stocks') return !!source && source.endpoint !== '/api/v1/stocks';
    if (key === 'cash' && (snapshot.cash.data.KRW == null || snapshot.cash.data.USD == null)) {
      missingAmount = true;
      return true;
    }
    return source != null;
  });
  if (missing.length) {
    if (missing.length === 1 && missingAmount) throw new AccountHold('invalid_amount');
    const error = new AccountHold(`missing_${missing[0]}`);
    if (missing.length > 1) error.missing = missing;
    throw error;
  }
  const krw = units(snapshot.cash.data.KRW, 0);
  const usd = units(snapshot.cash.data.USD, 2);
  const rate = units(snapshot.exchange.data, 2);
  if (!rate) throw new AccountHold('invalid_amount');
  const availableKrw = units(snapshot.krwPower.data[0].cashBuyingPower, 0);
  const availableUsd = units(snapshot.usdPower.data[0].cashBuyingPower, 2);
  const bySymbol = Map.groupBy(snapshot.stocks.data, (stock) => stock.symbol);
  function listing(symbol: string, currency: Currency) {
    const matches = bySymbol.get(symbol) ?? [];
    const [stock] = matches;
    if (
      matches.length !== 1 ||
      !nonblankText(symbol) ||
      !symbolPattern.test(symbol) ||
      (stock.currency !== undefined && stock.currency !== currency) ||
      (currency === 'USD'
        ? !usMarkets.has(stock.market)
        : currency !== 'KRW' || !['KOSPI', 'KOSDAQ', 'KONEX'].includes(stock.market)) ||
      (stock.isinCode && !isinPattern.test(stock.isinCode))
    )
      throw new AccountHold('listing_unknown');
    return [stock.market, symbol, stock.isinCode].filter(Boolean).join(':');
  }
  const holdings = snapshot.holdings.data[0].items.map((row) => {
    if (row.marketCountry !== (row.currency === 'USD' ? 'US' : 'KR'))
      throw new AccountHold('listing_unknown');
    const value = units(row.marketValue?.amount, row.currency === 'USD' ? 2 : 0);
    const quantity = units(row.quantity, 6);
    if (value === 0n || quantity === 0n) throw new AccountHold('invalid_holding');
    return {
      listingId: listing(row.symbol, row.currency),
      currency: row.currency,
      value,
      quantity,
    };
  });
  if (new Set(holdings.map((row) => row.listingId)).size !== holdings.length)
    throw new AccountHold('duplicate_holding');
  const { orders, reserved, reservations, triggeredConditions } = reconcileOrders(
    snapshot,
    listing,
  );
  const allocation = allocatePortfolio(
    {
      cashKrw: krw,
      cashUsdCents: usd,
      availableUsdCents: availableUsd,
      krwPerUsdHundredths: rate,
      holdings,
      reservations,
      triggeredConditions,
    },
    signals,
    feeBps,
  );
  const authority = sellAuthority(snapshot);
  const positions = holdings.map(({ listingId, quantity, value, currency }) => ({
    listingId,
    quantity: display(quantity, 6),
    valueKrw: display(value * (currency === 'USD' ? rate : 10000n), 4),
    ...authority(listingId, quantity, reserved.get(listingId) ?? 0n),
  }));
  const cash = [
    {
      currency: 'KRW',
      total: String(krw),
      available: String(availableKrw),
      difference: String(krw - availableKrw),
    },
    {
      currency: 'USD',
      total: display(usd, 2),
      available: display(availableUsd, 2),
      difference: display(usd - availableUsd, 2),
    },
  ];
  return {
    summary: {
      asOf,
      verification: verificationStatus(input),
      cash,
      positions,
      orders,
      equityKrw: display(allocation.equityKrwE4, 4),
      blockedReason: allocation.blockedReason,
    },
    allocation,
  };
}
