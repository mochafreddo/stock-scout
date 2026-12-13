import { isinPattern, usMarkets } from './toss-stock.ts';
import { record, symbolPattern } from './toss-values.ts';
import type { TradingForwardDay } from './trading-forward.ts';
import type { RiskJournal } from './trading-risk.ts';

type Mark = RiskJournal['entries'][number];
type Ratio = { n: bigint; d: bigint };
type Measurement =
  | {
      status: 'unknown';
      reason: 'opening_unavailable' | 'valuations_incomplete' | 'valuation_invalid';
    }
  | {
      status: 'measured';
      openingDate: string | null;
      valuationThrough: string;
      pnl: string;
      returnBps: number;
      maxDrawdownBps: number;
    };

function ratio(n: bigint, d: bigint): Ratio {
  let a = n;
  let b = d;
  while (b !== 0n) [a, b] = [b, a % b];
  return { n: n / a, d: d / a };
}

export function measureTradingPeriod(
  opening: { date: string | null; equityKrwE4: string } | null,
  marks: (Mark | undefined)[],
) {
  const result = measure(
    opening?.date ?? null,
    opening?.equityKrwE4,
    marks.map(
      (entry) =>
        entry && {
          date: entry.date,
          equity: entry.equityKrwE4,
          flows: entry.flows.map((flow) => ({
            before: flow.beforeKrwE4,
            amount: flow.amountKrwE4,
          })),
        },
    ),
  );
  if (result.status === 'unknown') return result;
  const { pnl, ...summary } = result;
  return { ...summary, pnlKrwE4: pnl };
}

export function measureUsdPeriod(
  openingDate: string | null,
  opening: string | undefined,
  days: (TradingForwardDay | undefined)[],
  cost = 0n,
) {
  const marks = days.map((day, index) => {
    if (!day?.observed || !day.usd) return undefined;
    const { equityCents, transferCents, beforeTransferCents } = day.usd;
    return {
      date: day.date,
      equity: String(BigInt(equityCents) - (index === days.length - 1 ? cost : 0n)),
      flows: transferCents === '0' ? [] : [{ before: beforeTransferCents, amount: transferCents }],
    };
  });
  const result = measure(openingDate, opening, marks);
  if (result.status === 'unknown') return 'unknown' as const;
  const { pnl, ...summary } = result;
  return { ...summary, pnlUsdCents: pnl };
}

function measure(
  openingDate: string | null,
  opening: string | undefined,
  marks: (
    | { date: string; equity: string; flows: { before: string; amount: string }[] }
    | undefined
  )[],
): Measurement {
  if (!opening) return { status: 'unknown', reason: 'opening_unavailable' };
  const last = marks.at(-1);
  if (!last || !marks.every((entry) => entry !== undefined))
    return { status: 'unknown', reason: 'valuations_incomplete' };

  let previous = BigInt(opening);
  let pnl = 0n;
  let wealth: Ratio = { n: 1n, d: 1n };
  let peak = wealth;
  let maxDrawdown: Ratio = { n: 0n, d: 1n };

  function revalue(value: bigint) {
    if (previous <= 0n || value < 0n) return false;
    wealth = ratio(wealth.n * value, wealth.d * previous);
    pnl += value - previous;
    previous = value;
    const current = wealth.n * peak.d;
    const high = peak.n * wealth.d;
    if (current >= high) {
      peak = wealth;
    } else if ((high - current) * maxDrawdown.d > maxDrawdown.n * high) {
      maxDrawdown = ratio(high - current, high);
    }
    return true;
  }

  for (const mark of marks) {
    for (const flow of mark.flows) {
      if (!revalue(BigInt(flow.before))) return { status: 'unknown', reason: 'valuation_invalid' };
      previous += BigInt(flow.amount);
    }
    if (!revalue(BigInt(mark.equity))) return { status: 'unknown', reason: 'valuation_invalid' };
  }

  const returnBps = Number(((wealth.n - wealth.d) * 10000n) / wealth.d);
  if (!Number.isSafeInteger(returnBps)) return { status: 'unknown', reason: 'valuation_invalid' };
  return {
    status: 'measured',
    openingDate,
    valuationThrough: last.date,
    pnl: String(pnl),
    returnBps,
    maxDrawdownBps: Number((maxDrawdown.n * 10000n) / maxDrawdown.d),
  };
}

export function measureBenchmark(series: unknown, dates: string[], cash = false) {
  if (!record(series)) return 'unknown' as const;
  const { values, listingId } = series;
  if (!cash) {
    if (typeof listingId !== 'string') return 'unknown' as const;
    const [market, symbol, isin, extra] = listingId.split(':');
    if (
      !usMarkets.has(market) ||
      !symbol ||
      !symbolPattern.test(symbol) ||
      (isin !== undefined && !isinPattern.test(isin)) ||
      extra !== undefined
    )
      return 'unknown' as const;
  }
  if (
    !Array.isArray(values) ||
    values.length !== dates.length + 1 ||
    !values.every((v) => typeof v === 'string' && /^[1-9]\d*$/.test(v))
  )
    return 'unknown' as const;
  const result = measure(
    null,
    values[0],
    dates.map((date, index) => ({ date, equity: values[index + 1], flows: [] })),
  );
  if (result.status !== 'measured') return 'unknown' as const;
  return {
    ...(!cash && typeof listingId === 'string' && { listingId }),
    returnBps: result.returnBps,
    maxDrawdownBps: result.maxDrawdownBps,
  };
}
