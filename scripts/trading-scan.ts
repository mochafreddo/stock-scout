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
  histories?: readonly {
    listingId: string;
    status: 'short' | 'short_gap' | 'complete' | 'gap' | 'unconfirmed';
  }[];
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
    row.histories?.some(({ status }) => status === 'gap' || status === 'unconfirmed') ||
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

function assessDay(calendar: readonly CalendarDay[], row: TradingScan | undefined, date: string) {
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

function gapReviews(rows: readonly TradingScan[]) {
  const observations = new Map<string, Map<string, boolean>>();
  for (const row of rows) {
    for (const { listingId, status } of row.histories ?? []) {
      const history = observations.get(listingId) ?? new Map<string, boolean>();
      observations.set(listingId, history);
      if (status !== 'unconfirmed')
        history.set(
          row.date,
          history.get(row.date) === true || status === 'gap' || status === 'short_gap',
        );
    }
  }
  return Array.from(observations, ([listingId, history]) => {
    const days = [...history.values()].filter(Boolean).length;
    return { listingId, days, review: history.size === 5 ? days >= 3 : null };
  });
}

export function assessTradingScan(
  calendar: readonly CalendarDay[],
  rows: readonly TradingScan[],
  date: string,
  configuration: string,
) {
  const window: TradingScan[] = [];
  function assess(day: string) {
    const runs = rows.filter((r) => r.date === day && r.configuration === configuration);
    const result = assessDay(calendar, runs[0], day);
    if (result.status !== 'calendar_unconfirmed') window.push(...runs);
    return result;
  }
  const today = assess(date);
  const days = [today];
  while (days.length < 5) {
    const previous = days.at(-1)?.previous;
    if (!previous) break;
    days.push(assess(previous));
  }
  return {
    ...today,
    gapReviews: gapReviews(window),
    next: 'next' in today ? today.next : 'hold',
    reviewReduction:
      (today.status === 'sample' && today.impossible) ||
      days.filter((day) => 'overBudget' in day && day.overBudget).length >= 2,
    qualified: days.length === 5 && days.every((day) => day.status === 'normal'),
  };
}
