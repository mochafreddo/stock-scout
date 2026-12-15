import { parseSessionInterval, validDate } from './toss-sessions.ts';
import { usMarkets } from './toss-stock.ts';
import { laterThan, validTime } from './toss-values.ts';

type CalendarDay = { date: string; regularMarket: { startTime: string; endTime: string } | null };
export type TradingScan = {
  date: string;
  configuration: string;
  stage: 'full' | 100 | 500;
  reservedMs: number;
  projection?: { minMs: number; maxMs: number; sample500Ms?: number };
  completedAt: string | null;
  markets: readonly string[];
  missing: readonly string[];
};

function evaluate(row: TradingScan, close: number, open: number) {
  const cutoff = open - 3600000;
  const available = cutoff - close - row.reservedMs;
  if (
    !Number.isSafeInteger(row.reservedMs) ||
    row.reservedMs < 0 ||
    available <= 0 ||
    !validTime(row.completedAt) ||
    Date.parse(row.completedAt) < close
  )
    return { status: 'incomplete' } as const;
  const late = laterThan(row.completedAt, new Date(cutoff).toISOString());
  const budgetMs = Math.floor(available * 0.8);
  const overBudget = laterThan(
    row.completedAt,
    new Date(close + row.reservedMs + budgetMs).toISOString(),
  );
  if (
    row.missing.length ||
    row.markets.length !== usMarkets.size ||
    [...usMarkets].some((m) => !row.markets.includes(m))
  )
    return { status: 'incomplete', overBudget: row.stage === 'full' && overBudget } as const;
  if (row.stage !== 'full') {
    const range = row.projection;
    if (
      !range ||
      !Number.isSafeInteger(range.minMs) ||
      !Number.isSafeInteger(range.maxMs) ||
      range.minMs < 0 ||
      range.maxMs < range.minMs ||
      late
    )
      return { status: 'incomplete' } as const;
    const impossible = range.minMs > budgetMs;
    let next: 'hold' | 'full' | 500 = 'hold';
    if (range.maxMs <= budgetMs) next = 'full';
    else if (
      !impossible &&
      row.stage === 100 &&
      range.sample500Ms !== undefined &&
      Number.isSafeInteger(range.sample500Ms) &&
      range.sample500Ms > 0 &&
      range.sample500Ms <= budgetMs
    )
      next = 500;
    return { status: 'sample', next, impossible, budgetMs } as const;
  }
  return {
    status: late ? 'late' : overBudget ? 'warning' : 'normal',
    budgetMs,
    overBudget,
  } as const;
}

function assessDay(
  calendar: readonly CalendarDay[],
  rows: readonly TradingScan[],
  date: string,
  configuration: string,
) {
  const unknown = { status: 'calendar_unconfirmed', previous: null } as const;
  if (!validDate(date)) return unknown;
  let current = date;
  let open: number | undefined;
  for (let i = 0; i < calendar.length; i++) {
    const entries = calendar.filter((d) => d.date === current);
    if (entries.length !== 1) return unknown;
    const day = entries[0];
    if (day.regularMarket !== null) {
      const session = parseSessionInterval(day.regularMarket, current, 'regularMarket');
      if (typeof session === 'string') return unknown;
      if (open !== undefined) {
        const row = rows.find((r) => r.date === date && r.configuration === configuration);
        const result = row
          ? evaluate(row, Date.parse(session.endTime), open)
          : { status: 'incomplete' as const };
        return { ...result, previous: current };
      }
      open = Date.parse(session.startTime);
    } else if (current === date) return unknown;
    current = new Date(Date.parse(current) - 86400000).toISOString().slice(0, 10);
  }
  return unknown;
}

export function assessTradingScan(
  calendar: readonly CalendarDay[],
  rows: readonly TradingScan[],
  date: string,
  configuration: string,
) {
  const today = assessDay(calendar, rows, date, configuration);
  const days = [today];
  while (days.length < 5) {
    const previous = days.at(-1)?.previous;
    if (!previous) break;
    days.push(assessDay(calendar, rows, previous, configuration));
  }
  return {
    ...today,
    next: 'next' in today ? today.next : 'hold',
    reviewReduction:
      (today.status === 'sample' && today.impossible) ||
      days.filter((day) => 'overBudget' in day && day.overBudget).length >= 2,
    qualified: days.length === 5 && days.every((day) => day.status === 'normal'),
  };
}
