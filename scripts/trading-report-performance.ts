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
      pnlKrwE4: string;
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
): Measurement {
  if (!opening) return { status: 'unknown', reason: 'opening_unavailable' };
  const last = marks.at(-1);
  if (!last || !marks.every((entry) => entry !== undefined))
    return { status: 'unknown', reason: 'valuations_incomplete' };

  let previous = BigInt(opening.equityKrwE4);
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
      if (!revalue(BigInt(flow.beforeKrwE4)))
        return { status: 'unknown', reason: 'valuation_invalid' };
      previous += BigInt(flow.amountKrwE4);
    }
    if (!revalue(BigInt(mark.equityKrwE4)))
      return { status: 'unknown', reason: 'valuation_invalid' };
  }

  const returnBps = Number(((wealth.n - wealth.d) * 10000n) / wealth.d);
  if (!Number.isSafeInteger(returnBps)) return { status: 'unknown', reason: 'valuation_invalid' };
  return {
    status: 'measured',
    openingDate: opening.date,
    valuationThrough: last.date,
    pnlKrwE4: String(pnl),
    returnBps,
    maxDrawdownBps: Number((maxDrawdown.n * 10000n) / maxDrawdown.d),
  };
}
