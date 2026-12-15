import { usDate, validDate } from './toss-sessions.ts';
import { laterThan, nonblankText, record, validTime, wholeSecondMillis } from './toss-values.ts';
import { readTradingForward, type TradingForwardDay } from './trading-forward.ts';
import {
  measureBenchmark,
  measureTradingPeriod,
  measureUsdPeriod,
} from './trading-report-performance.ts';
import { forwardBook, studyPerformance } from './trading-study-performance.ts';

type Scope = { accountId: string; strategyVersion: string };
type AiObservation = Scope & {
  date: string;
  observedAt: string;
  status: 'completed' | 'failed' | 'not_run';
};

type Alternative = { directory: string; strategyVersion: string };

export type TradingReportSource = {
  directory: string;
  retentionDays: number;
  ai?: readonly AiObservation[];
  alternatives?: readonly Alternative[];
  comparisons?: readonly unknown[];
};

function readSource(directory: string, scope: Scope) {
  const forward = readTradingForward(directory);
  if (
    forward.plan.source !== 'synthetic' ||
    forward.plan.accountId !== scope.accountId ||
    forward.plan.strategy.version !== scope.strategyVersion ||
    forward.journal.accountId !== scope.accountId ||
    forward.journal.strategyVersion !== scope.strategyVersion
  )
    throw new Error('REPORT_SCOPE_MISMATCH');
  return forward;
}

function withinWindow(time: string, from: string, through: string) {
  return validTime(time) && !laterThan(from, time) && !laterThan(time, through);
}

function aiStatus(
  source: TradingReportSource,
  scope: Scope,
  date: string,
  from: string,
  through: string,
): AiObservation['status'] | 'unknown' {
  const observations = source.ai?.filter(
    (row) =>
      row.accountId === scope.accountId &&
      row.strategyVersion === scope.strategyVersion &&
      row.date === date &&
      withinWindow(row.observedAt, from, through) &&
      usDate.format(new Date(row.observedAt)) >= date,
  );
  const status = observations?.length === 1 ? observations[0].status : null;
  if (status === 'failed' || status === 'completed' || status === 'not_run') return status;
  return 'unknown';
}

function detail(day: TradingForwardDay, equityKrwE4: string | null) {
  const account: 'reconciled' | 'unavailable' | 'unknown' | 'measured' =
    day.status === 'reconciled'
      ? 'reconciled'
      : day.status === 'account_missing'
        ? 'unavailable'
        : equityKrwE4 === null
          ? 'unknown'
          : 'measured';
  return {
    account,
    status: day.status,
    evidence: {
      observedAt: day.observedAt,
      reconciledAt: day.reconciledAt,
      observed: day.observed,
      reasons: day.reasons,
      decisions: day.decisions,
      excluded: day.excluded,
      orders: day.orders,
      cashUsdCents: account === 'measured' || account === 'reconciled' ? day.cashUsdCents : null,
      equityKrwE4,
      positions: account === 'measured' || account === 'reconciled' ? day.positions : null,
      risk: day.risk,
      completedTrades: day.completedTrades,
    },
  };
}

type TradingReportDay = { date: string; ai: ReturnType<typeof aiStatus> } & (
  | ReturnType<typeof detail>
  | { status: 'missing_record'; account: 'unknown'; evidence: null }
  | { status: 'account_missing'; account: 'unavailable'; evidence: null }
);

function visibleSource(source: TradingReportSource, scope: Scope, cutoff: string, asOf: string) {
  const endDate = usDate.format(new Date(asOf));
  const forward = readSource(source.directory, scope);
  if (
    forward.plan.reportRetentionDays !== undefined &&
    forward.plan.reportRetentionDays < source.retentionDays
  )
    cutoff = reportCutoff(forward.plan.reportRetentionDays, asOf);
  const startDate = usDate.format(new Date(cutoff));
  const saved = new Map<string, TradingForwardDay>();
  const expired = new Set<string>();
  for (const day of forward.days) {
    if (day.status === 'expired') expired.add(day.date);
    else saved.set(day.date, day);
  }
  const marks = new Map(forward.journal.entries.map((mark) => [mark.date, mark]));
  const days = forward.plan.dates.flatMap<TradingReportDay>((date) => {
    if (!validDate(date) || date < startDate || date > endDate) return [];
    const day = saved.get(date);
    if (expired.has(date) || (day && laterThan(cutoff, day.observedAt))) return [];
    const ai = aiStatus(source, scope, date, cutoff, asOf);
    if (!day || !withinWindow(day.observedAt, cutoff, asOf))
      return [{ date, ai, status: 'missing_record', account: 'unknown', evidence: null }];
    if (day.reconciledAt && !withinWindow(day.reconciledAt, cutoff, asOf))
      return [{ date, ai, status: 'account_missing', account: 'unavailable', evidence: null }];
    return [{ date, ai, ...detail(day, marks.get(date)?.equityKrwE4 ?? null) }];
  });
  const sameDateMarks = new Set(
    days.flatMap(({ date, evidence }) =>
      evidence && !evidence.reconciledAt && usDate.format(new Date(evidence.observedAt)) === date
        ? [date]
        : [],
    ),
  );
  return { forward, saved, days, marks, sameDateMarks, endDate };
}

type VisibleSource = ReturnType<typeof visibleSource>;

function monthOf(date: string) {
  return date.slice(0, 7);
}

function quarterOf(date: string) {
  return `${date.slice(0, 4)}-Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;
}

function summarizePeriod(
  { forward, saved, days, marks, sameDateMarks, endDate }: VisibleSource,
  period: string,
  periodOf: (date: string) => string,
) {
  const planned = forward.plan.dates.filter((date) => periodOf(date) === period && date <= endDate);
  const first = forward.plan.dates.indexOf(planned[0]);
  const previousDate = forward.plan.dates[first - 1];
  const opening =
    first === 0
      ? { date: null, equityKrwE4: String(BigInt(forward.plan.initialKrw) * 10000n) }
      : previousDate && sameDateMarks.has(previousDate)
        ? (marks.get(previousDate) ?? null)
        : null;
  const rows = days.filter(({ date }) => periodOf(date) === period);
  return {
    planned,
    usd(cost = 0n) {
      const initial =
        first === 0
          ? forward.plan.cashUsdCents
          : previousDate && sameDateMarks.has(previousDate)
            ? saved.get(previousDate)?.usd?.equityCents
            : undefined;
      return measureUsdPeriod(
        previousDate ?? null,
        initial,
        planned.map((date) => (sameDateMarks.has(date) ? saved.get(date) : undefined)),
        cost,
      );
    },
    valuationTimes: [
      days.find(({ date }) => date === previousDate)?.evidence?.observedAt,
      ...rows.map(({ evidence }) => evidence?.observedAt),
    ],
    summary: {
      period,
      firstDate: planned[0] ?? null,
      lastDate: planned.at(-1) ?? null,
      plannedDays: planned.length,
      observedDays: rows.filter(({ evidence }) => evidence?.observed).length,
      completedTrades: rows.reduce(
        (count, { evidence }) => count + (evidence?.completedTrades.length ?? 0),
        0,
      ),
      performance: measureTradingPeriod(
        opening,
        planned.map((date) => (sameDateMarks.has(date) ? marks.get(date) : undefined)),
      ),
    },
  };
}

function readAlternative(
  alternative: Alternative,
  scope: Scope,
  cutoff: string,
  asOf: string,
  retentionDays: number,
) {
  const { strategyVersion, directory } = alternative;
  try {
    return {
      strategyVersion,
      data: visibleSource(
        { directory, retentionDays },
        { ...scope, strategyVersion },
        cutoff,
        asOf,
      ),
    };
  } catch {
    return { strategyVersion, data: null };
  }
}

function comparisonEvidence(
  source: TradingReportSource,
  scope: Scope,
  active: ReturnType<typeof summarizePeriod>,
  asOf: string,
) {
  const [opening, ...times] = active.valuationTimes;
  const last = times.at(-1);
  const rows = source.comparisons
    ?.filter(record)
    .filter(
      (row) =>
        row.accountId === scope.accountId &&
        row.strategyVersion === scope.strategyVersion &&
        row.period === active.summary.period,
    );
  if (!last || rows?.length !== 1) return;
  const [row] = rows;
  const supplied = row.times;
  if (
    row.source !== 'synthetic' ||
    row.currency !== 'USD' ||
    row.basis !== 'net_total_return' ||
    row.openingAt !== (opening ?? null) ||
    !validTime(row.observedAt) ||
    !withinWindow(row.observedAt, last, asOf) ||
    !Array.isArray(supplied) ||
    supplied.length !== active.planned.length ||
    times.some((at, i) => !at || supplied[i] !== at)
  )
    return;
  return row;
}

function benchmarks(row: Record<string, unknown> | undefined, dates: string[]) {
  if (!row) return 'unknown' as const;
  const sp500 = measureBenchmark(row.sp500, dates);
  const nasdaq100 = measureBenchmark(row.nasdaq100, dates);
  const cash = measureBenchmark(row.cash, dates, true);
  if (sp500 !== 'unknown' && nasdaq100 !== 'unknown' && sp500.listingId === nasdaq100.listingId)
    return { sp500: 'unknown', nasdaq100: 'unknown', cash } as const;
  return { sp500, nasdaq100, cash };
}

function compareQuarter(
  primary: VisibleSource,
  active: ReturnType<typeof summarizePeriod>,
  { strategyVersion, data }: ReturnType<typeof readAlternative>,
  costs: unknown,
) {
  const { performance, period } = active.summary;
  if (!data) return { strategyVersion, status: 'unknown', reason: 'source_unavailable' } as const;
  const other = summarizePeriod(data, period, quarterOf);
  const alternative = other.summary.performance;
  if (
    primary.forward.plan.strategy.evaluation !== data.forward.plan.strategy.evaluation ||
    primary.forward.plan.initialKrw !== data.forward.plan.initialKrw ||
    primary.forward.plan.cashUsdCents !== data.forward.plan.cashUsdCents ||
    active.planned.length !== other.planned.length ||
    active.planned.some((date, index) => date !== other.planned[index])
  )
    return { strategyVersion, status: 'unknown', reason: 'scope_incomparable' } as const;
  if (
    active.summary.observedDays !== active.planned.length ||
    other.summary.observedDays !== other.planned.length ||
    performance.status !== 'measured' ||
    alternative.status !== 'measured' ||
    performance.openingDate !== alternative.openingDate
  )
    return { strategyVersion, status: 'unknown', reason: 'evidence_incomplete' } as const;
  if (
    active.valuationTimes.some((time, index) => {
      const compared = other.valuationTimes[index];
      if (!time || !compared) return time !== compared;
      return laterThan(time, compared) || laterThan(compared, time);
    })
  )
    return { strategyVersion, status: 'unknown', reason: 'scope_incomparable' } as const;
  const matches = Array.isArray(costs)
    ? costs.filter(record).filter((cost) => cost.strategyVersion === strategyVersion)
    : [];
  const cents = matches.length === 1 ? matches[0].usdCents : undefined;
  const adjusted =
    typeof cents === 'string' && /^(0|[1-9]\d*)$/.test(cents)
      ? other.usd(BigInt(cents))
      : 'unknown';
  const current = active.usd();
  return {
    strategyVersion,
    status: 'compared',
    usdPerformance: other.usd(),
    switchCost:
      adjusted !== 'unknown' && current !== 'unknown' && typeof cents === 'string'
        ? {
            strategyVersion,
            usdCents: cents,
            netDifferenceBps: adjusted.returnBps - current.returnBps,
          }
        : null,
    performance: alternative,
    returnDifferenceBps: alternative.returnBps - performance.returnBps,
    drawdownDifferenceBps: alternative.maxDrawdownBps - performance.maxDrawdownBps,
  } as const;
}

export function readTradingReport(
  source: TradingReportSource,
  scope: Scope,
  asOf = new Date().toISOString(),
) {
  if (!nonblankText(scope.accountId) || !nonblankText(scope.strategyVersion))
    throw new RangeError('REPORT_WINDOW_INVALID');
  const cutoff = reportCutoff(source.retentionDays, asOf);
  const primary = visibleSource(source, scope, cutoff, asOf);
  const versions = new Set([scope.strategyVersion]);
  const alternatives: ReturnType<typeof readAlternative>[] = [];
  for (const candidate of source.alternatives ?? []) {
    if (!nonblankText(candidate.strategyVersion) || versions.has(candidate.strategyVersion))
      continue;
    versions.add(candidate.strategyVersion);
    alternatives.push(readAlternative(candidate, scope, cutoff, asOf, source.retentionDays));
  }
  const months = [...new Set(primary.days.map(({ date }) => monthOf(date)))].map(
    (period) => summarizePeriod(primary, period, monthOf).summary,
  );
  const quarters = [...new Set(primary.days.map(({ date }) => quarterOf(date)))].map((period) => {
    const active = summarizePeriod(primary, period, quarterOf);
    const usdPerformance = active.usd();
    const evidence =
      usdPerformance === 'unknown' ? undefined : comparisonEvidence(source, scope, active, asOf);
    const compared = alternatives.map((alternative) =>
      compareQuarter(primary, active, alternative, evidence?.switchCosts),
    );
    const costs = compared.flatMap((item) =>
      item.status === 'compared' && item.switchCost ? [item.switchCost] : [],
    );
    return {
      ...active.summary,
      alternatives: compared,
      benchmark: benchmarks(evidence, active.planned),
      usdPerformance,
      switchCosts: costs.length ? costs : ('unknown' as const),
    };
  });
  const { plan } = primary.forward;
  const visible = primary.days.flatMap(({ date }) => primary.saved.get(date) ?? []);
  const study =
    plan.strategy.study &&
    visible.length === plan.dates.length &&
    primary.days.every((d) => d.evidence?.observed) &&
    visible.every((d) => d.usd?.transferCents === '0')
      ? studyPerformance(forwardBook(visible), BigInt(plan.cashUsdCents))
      : null;
  return {
    strategyVersion: scope.strategyVersion,
    asOf,
    days: primary.days,
    months,
    quarters,
    ...(plan.strategy.study && { study }),
  };
}

function reportCutoff(days: number, asOf: string) {
  const seconds = days * 86_400;
  const cutoffTime = validTime(asOf) ? wholeSecondMillis(asOf) - seconds * 1000 : NaN;
  if (
    !Number.isSafeInteger(days) ||
    seconds <= 0 ||
    !Number.isFinite(cutoffTime) ||
    cutoffTime < Date.UTC(100, 0, 1)
  )
    throw new RangeError('REPORT_WINDOW_INVALID');
  return new Date(cutoffTime).toISOString().replace('.000Z', `${/\.\d+/.exec(asOf)?.[0] ?? ''}Z`);
}
export type TradingReport = ReturnType<typeof readTradingReport>;
