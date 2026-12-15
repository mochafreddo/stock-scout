import type { TradingBacktestResult } from './trading-backtest.ts';
import type { TradingForwardDay } from './trading-forward.ts';

type Fill = {
  date: string;
  listingId: string;
  side: 'buy' | 'sell';
  amount: bigint;
  cost: bigint;
  quantity: bigint;
};
type Day = {
  date: string;
  adjustments: NonNullable<TradingForwardDay['adjustments']>;
  cash: bigint;
  equity: bigint;
  decisions: TradingForwardDay['decisions'];
  fills: Fill[];
};
type Lot = {
  listingId: string;
  date: string;
  quantity: bigint;
  net: bigint;
  cost: bigint;
  heldDays?: number;
};

export function forwardBook(days: readonly TradingForwardDay[]): Day[] {
  return days.map((day) => ({
    date: day.date,
    adjustments: day.adjustments ?? [],
    cash: BigInt(day.cashUsdCents),
    equity: BigInt(day.usd?.equityCents ?? '0'),
    decisions: day.decisions,
    fills: day.orders
      .filter((o) => BigInt(o.quantityMicros) > 0n)
      .map((o) => ({
        date: day.date,
        listingId: o.listingId,
        side: o.side,
        amount: BigInt(o.amountUsdCents),
        cost: BigInt(o.feeUsdCents),
        quantity: BigInt(o.quantityMicros),
      })),
  }));
}
export function backtestBook(path: TradingBacktestResult['paths']['base']): Day[] {
  const orders = Map.groupBy(path.orders, (o) => o.date);
  return path.days.map((day) => ({
    date: day.date,
    adjustments: day.adjustments ?? [],
    cash: day.cashUsdCents,
    equity: day.equityUsdCents,
    decisions: day.studyDecisions ?? [],
    fills: (orders.get(day.date) ?? [])
      .filter((o) => o.quantityMicros > 0n)
      .map((o) => ({
        date: o.date,
        listingId: o.listingId,
        side: o.side,
        amount: o.filledUsdCents,
        cost: o.totalUsdCents,
        quantity: o.quantityMicros,
      })),
  }));
}
function elapsed(start: string, end: string) {
  return (Date.parse(end) - Date.parse(start)) / 86400000;
}
function lots(book: Day[]) {
  const open = new Map<string, Lot[]>(),
    all: Lot[] = [];
  for (const day of book) {
    for (const change of day.adjustments) {
      const queue = open.get(change.listingId) ?? [];
      let shares = queue.reduce((sum, l) => sum + l.quantity, 0n);
      let adjusted = BigInt(change.quantityMicros),
        dividend = BigInt(change.dividendCents);
      for (const lot of queue) {
        const credit = (dividend * lot.quantity) / shares;
        const quantity = (adjusted * lot.quantity) / shares;
        if (!quantity) throw new RangeError('Split below lot precision');
        shares -= lot.quantity;
        adjusted -= quantity;
        dividend -= credit;
        lot.quantity = quantity;
        lot.net += credit;
      }
    }
    for (const { listingId, date, quantity, side, amount, cost } of day.fills) {
      const queue = open.get(listingId) ?? [];
      if (side === 'buy') {
        const lot = { listingId, date, quantity, net: -amount - cost, cost };
        all.push(lot);
        queue.push(lot);
        open.set(listingId, queue);
        continue;
      }
      let left = quantity,
        proceeds = amount,
        fees = cost;
      while (left > 0n) {
        const lot = queue[0];
        if (!lot) throw new Error('Unmatched study sale');
        const sold = lot.quantity < left ? lot.quantity : left;
        const share = (proceeds * sold) / left,
          fee = (fees * sold) / left;
        lot.net += share - fee;
        lot.cost += fee;
        lot.quantity -= sold;
        proceeds -= share;
        fees -= fee;
        left -= sold;
        if (!lot.quantity) {
          lot.heldDays = elapsed(lot.date, date);
          queue.shift();
        }
      }
    }
  }
  return all;
}
function mean(values: number[]) {
  return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
}
function rate(count: number, total: number) {
  return total ? count / total : null;
}
export function additionalBuys(base: Day[], alternative: Day[]) {
  const keys = new Set(
    base.flatMap((day) =>
      day.fills.filter((o) => o.side === 'buy').map((o) => o.date + o.listingId),
    ),
  );
  const extra = lots(alternative).filter((o) => !keys.has(o.date + o.listingId));
  const closed = extra.filter((o) => !o.quantity);
  return {
    count: extra.length,
    open: extra.length - closed.length,
    netUsdCents: String(closed.reduce((s, o) => s + o.net, 0n)),
    costUsdCents: String(extra.reduce((s, o) => s + o.cost, 0n)),
    winRate: rate(closed.filter((o) => o.net > 0n).length, closed.length),
    averageHoldingDays: mean(closed.map((o) => o.heldDays ?? 0)),
  };
}
export function studyPerformance(book: Day[], initial: bigint) {
  let prior = Number(initial),
    peak = prior,
    drawdown = 0,
    turnover = 0,
    cost = 0n,
    signals = 0,
    held = 0,
    total = 0,
    excluded = 0;
  const returns: number[] = [],
    cash: number[] = [];
  const cycles = new Map<string, bigint>(),
    pnl: number[] = [];
  const quantities = new Map<string, bigint>();
  for (const day of book) {
    const equity = Number(day.equity);
    if (equity <= 0) return null;
    returns.push(equity / prior - 1);
    prior = equity;
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, (100 * (peak - equity)) / peak);
    cash.push(Number(day.cash) / equity);
    for (const d of day.decisions) {
      if (['OUTSIDE_BUY_MARKETS', 'OUTSIDE_COMMON_UNIVERSE', 'INELIGIBLE_TYPE'].includes(d.reason))
        continue;
      total++;
      if (d.signal === 'excluded') excluded++;
      if (d.signal === 'entry' || d.reason === 'MOMENTUM_UNCONFIRMED') {
        signals++;
        if (!day.fills.some((o) => o.side === 'buy' && o.listingId === d.listingId)) held++;
      }
    }
    for (const { listingId, quantityMicros, dividendCents } of day.adjustments) {
      quantities.set(listingId, BigInt(quantityMicros));
      cycles.set(listingId, (cycles.get(listingId) ?? 0n) + BigInt(dividendCents));
    }
    for (const o of day.fills) {
      turnover += Number(o.amount);
      cost += o.cost;
      const id = o.listingId,
        sign = o.side === 'buy' ? 1n : -1n;
      const remaining = (quantities.get(id) ?? 0n) + sign * o.quantity;
      quantities.set(id, remaining);
      const net = (cycles.get(id) ?? 0n) - sign * o.amount - o.cost;
      if (!remaining) {
        pnl.push(Number(net));
        cycles.delete(id);
      } else cycles.set(id, net);
    }
  }
  const end = book.at(-1);
  if (!end) return null;
  const days = elapsed(book[0].date, end.date);
  const avg = mean(returns) ?? 0;
  const deviation = Math.sqrt(
    returns.reduce((sum, r) => sum + (r - avg) ** 2, 0) / (returns.length - 1),
  );
  const downside = Math.sqrt(
    returns.reduce((sum, r) => sum + Math.min(0, r) ** 2, 0) / returns.length,
  );
  const wins = pnl.filter((v) => v > 0),
    losses = pnl.filter((v) => v < 0);
  const gain = mean(wins),
    loss = mean(losses);
  const cagr = 100 * ((prior / Number(initial)) ** (365 / days) - 1);
  return {
    finalUsdCents: String(end.equity),
    cagrPercent: days && Number.isFinite(cagr) ? cagr : null,
    maxDrawdownPercent: drawdown,
    downside,
    sharpe: deviation ? (Math.sqrt(252) * avg) / deviation : null,
    sortino: downside ? (Math.sqrt(252) * avg) / downside : null,
    closedTrades: pnl.length,
    winRate: rate(wins.length, pnl.length),
    payoffRatio: gain && loss ? -gain / loss : null,
    turnover: turnover / (mean(book.map((d) => Number(d.equity))) ?? 1),
    costUsdCents: String(cost),
    averageCashWeight: mean(cash),
    buyHoldRate: rate(held, signals),
    exclusionRate: rate(excluded, total),
  };
}
