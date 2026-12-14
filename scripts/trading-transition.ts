import { isDeepStrictEqual } from 'node:util';
import { usDate, validDate } from './toss-sessions.ts';
import { laterThan, record, validTime } from './toss-values.ts';
import { captureTradingSource, type TradingControlSource } from './trading-control.ts';
import type { ExecutionPlan, ExecutionResult } from './trading-execution.ts';
import { approvedTradingNotificationTarget } from './trading-notification.ts';
import {
  monitorTradingNotifications,
  notifyTradingDaily,
  runTradingWithNotifications,
} from './trading-notification-workflow.ts';
import {
  readTradingOwner,
  readTradingSnapshot,
  recordTradingFailure,
  type TradingOwnerRecord,
  verifyTradingDaily,
} from './trading-order-owner.ts';
import { readTradingReport, type TradingReportSource } from './trading-report.ts';
import type { RiskDay } from './trading-risk.ts';

type Slot = {
  mode: 'synthetic';
  trigger: 'scheduled' | 'manual';
  date: string;
  opensAt: string;
  closesAt: string;
};

function syntheticJob({ mode, trigger }: Slot) {
  return mode === 'synthetic' && (trigger === 'scheduled' || trigger === 'manual');
}

export function currentTradingSlot(slot: Slot, at: string) {
  const { date, opensAt, closesAt } = slot;
  return (
    syntheticJob(slot) &&
    validTime(at) &&
    validTime(opensAt) &&
    validTime(closesAt) &&
    [opensAt, at, closesAt].every((time) => usDate.format(new Date(time)) === date) &&
    !laterThan(opensAt, at) &&
    laterThan(closesAt, at)
  );
}

export async function runTradingReportJob(
  source: Parameters<typeof notifyTradingDaily>[0],
  report: TradingReportSource,
  slot: Slot & { action: 'inspect' | 'daily' },
) {
  const at = source.now();
  if (!currentTradingSlot(slot, at)) return null;
  if (slot.action === 'inspect') {
    const generated = readTradingReport(report, source.scope, at).days.some(
      (day) => day.date === slot.date && day.evidence,
    );
    return generated ? 'generated' : null;
  }
  if (slot.action !== 'daily') return null;
  return notifyTradingDaily(source, report, slot.date, (time) => currentTradingSlot(slot, time));
}

const required = {
  mode: 'synthetic',
  configuration: 'verified',
  schedule: 'verified',
  permissions: 'verified',
  stateIsolation: 'verified',
  authoritySeparation: 'verified',
  authenticationOwner: 'oci',
  rateOwner: 'oci',
  mac: 'clear',
  dot: 'clear',
  mcp: 'clear',
  protectedAccess: 'verified',
} as const;

type Shutdown = {
  scheduled: 'stopped';
  manual: 'stopped';
  direct: 'stopped';
  bootEnabled: false;
  lastDate: string;
  inFlight: 0;
  lastDelivery: 'accepted' | 'rejected' | 'not_sent';
  checkedAt: string;
};

const inactivePaths = {
  mac: { scheduled: 'stopped', manual: 'blocked', tokenRefresh: 'stopped', inFlight: 0 },
  dot: { scheduled: 'stopped', direct: 'blocked', inFlight: 0 },
  mcp: { connected: false, toolAccess: 'blocked', inFlight: 0 },
} as const;

type RuntimeAccess = { user: string; orderKey: boolean; writeAttempts: boolean };
type RuntimeStorage = { state: string; credential: string };

type RuntimeRoute = {
  host: 'oci';
  instance: string;
  client: string;
  tossState: string;
  attempts: string;
  version: string;
  node: string;
};

export type TradingTransitionEvidence = Partial<
  typeof required & {
    observedAt: string;
    version: string;
    runtime: typeof inactivePaths & {
      accountId: string;
      strategyVersion: string;
      observedAt: string;
      calendar: { date: string; open: boolean }[];
      timer: {
        firstDate: string;
        timezone: string;
        active: boolean;
        enabled: boolean;
        persistent: boolean;
      };
      scheduled: RuntimeRoute;
      manual: RuntimeRoute;
      paper: RuntimeStorage;
      live: RuntimeStorage;
      orderUser: string;
      report: RuntimeAccess;
      alert: RuntimeAccess;
    };
    receipt: { date: string; recipient: string; confirmedAt: string };
    approval: {
      action: 'approve_transition';
      accountId: string;
      strategyVersion: string;
      recipient: string;
      version: string;
      approvedAt: string;
      lastDates: { investmentReport: string; candidateAlert: string };
      nextDate: string;
      timezone: string;
    };
    investmentReport: Shutdown;
    candidateAlert: Shutdown;
  }
>;

function runtimeId(value: unknown) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(value) && value !== 'unknown';
}

function validTimeZone(zone: string) {
  if (typeof zone !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function follows(time: unknown, previous: unknown) {
  return validTime(time) && validTime(previous) && laterThan(time, previous);
}

function consecutiveSessions(
  calendar: { date: string; open: boolean }[],
  last: string,
  next: string,
) {
  if (!Array.isArray(calendar) || calendar.length < 2 || last >= next) return false;
  if (calendar[0]?.date !== last || calendar.at(-1)?.date !== next) return false;
  for (const [index, day] of calendar.entries()) {
    if (!validDate(day?.date) || day.open !== (index === 0 || index === calendar.length - 1))
      return false;
    if (index && Date.parse(day.date) - Date.parse(calendar[index - 1].date) !== 86_400_000)
      return false;
  }
  return true;
}

function runtimeBlockers(
  scope: TradingControlSource['scope'],
  { runtime, version, observedAt, approval }: TradingTransitionEvidence,
) {
  if (!runtime) return ['runtime'];
  const blockers: string[] = [];
  const { paper, live, orderUser, report, alert, scheduled: route } = runtime;
  const stores = [paper?.state, live?.state, route?.tossState, route?.attempts];
  if (
    !stores.every(runtimeId) ||
    new Set(stores).size !== stores.length ||
    !runtimeId(paper?.credential) ||
    !runtimeId(live?.credential) ||
    paper.credential === live.credential
  )
    blockers.push('stateIsolation');
  if (
    !runtimeId(orderUser) ||
    [report, alert].some(
      (access) =>
        !runtimeId(access?.user) ||
        access.user === orderUser ||
        access.orderKey !== false ||
        access.writeAttempts !== false,
    )
  )
    blockers.push('authoritySeparation');
  for (const path of ['mac', 'dot', 'mcp'] as const) {
    if (!isDeepStrictEqual(runtime[path], inactivePaths[path])) blockers.push(path);
  }
  if (
    runtime.accountId !== scope.accountId ||
    runtime.strategyVersion !== scope.strategyVersion ||
    runtime.observedAt !== observedAt ||
    route?.host !== 'oci' ||
    route.version !== version ||
    route.node !== process.versions.node ||
    ![route.instance, route.client, route.tossState, route.attempts].every(runtimeId) ||
    route.tossState === route.attempts ||
    !isDeepStrictEqual(route, runtime.manual)
  )
    blockers.push('runtime');
  const timer = runtime.timer;
  const investment = approval?.lastDates?.investmentReport;
  const candidate = approval?.lastDates?.candidateAlert;
  if (
    !validDate(investment) ||
    !validDate(candidate) ||
    !validDate(approval?.nextDate) ||
    !consecutiveSessions(
      runtime.calendar,
      investment > candidate ? investment : candidate,
      approval.nextDate,
    ) ||
    !validTime(approval.approvedAt) ||
    approval.nextDate < usDate.format(new Date(approval.approvedAt)) ||
    timer?.firstDate !== approval.nextDate ||
    timer.active !== true ||
    timer.enabled !== true ||
    timer.persistent !== false ||
    !validTimeZone(timer.timezone) ||
    timer.timezone !== approval.timezone
  )
    blockers.push('schedule');
  return blockers;
}

export function assessTradingTransition(
  source: Parameters<typeof notifyTradingDaily>[0],
  report: TradingReportSource,
  evidence: TradingTransitionEvidence = {},
  owner?: TradingOwnerRecord,
) {
  const at = source.now();
  const { version, observedAt, receipt, approval } = evidence;
  const blockers: string[] = [];
  for (const key of Object.keys(required) as (keyof typeof required)[]) {
    if (evidence[key] !== required[key]) blockers.push(key);
  }
  if (typeof version !== 'string' || !/^[a-f0-9]{40}$/.test(version)) blockers.push('version');
  if (
    !validTime(at) ||
    !validTime(observedAt) ||
    laterThan(observedAt, at) ||
    usDate.format(new Date(observedAt)) !== usDate.format(new Date(at))
  )
    blockers.push('observedAt');
  blockers.push(...runtimeBlockers(source.scope, evidence));
  const target = approvedTradingNotificationTarget(source.notificationChannel, 'daily');
  const daily = receipt && verifyTradingDaily(source, report, receipt.date, at, owner);
  if (!daily?.delivery) blockers.push('delivery');
  if (!daily?.generated) blockers.push('report');
  if (
    !receipt ||
    !target ||
    target.recipient !== receipt.recipient ||
    !follows(receipt.confirmedAt, daily?.delivery)
  )
    blockers.push('receipt');
  if (
    approval?.action !== 'approve_transition' ||
    approval.accountId !== source.scope.accountId ||
    approval.strategyVersion !== source.scope.strategyVersion ||
    approval.version !== version ||
    approval.recipient !== receipt?.recipient ||
    !follows(approval.approvedAt, receipt?.confirmedAt)
  )
    blockers.push('approval');
  for (const key of ['investmentReport', 'candidateAlert'] as const) {
    const job = evidence[key];
    if (
      job?.scheduled !== 'stopped' ||
      job.manual !== 'stopped' ||
      job.direct !== 'stopped' ||
      job.bootEnabled !== false ||
      !validDate(job.lastDate) ||
      job.lastDate !== approval?.lastDates?.[key] ||
      job.inFlight !== 0 ||
      !['accepted', 'rejected', 'not_sent'].includes(job.lastDelivery) ||
      !follows(job.checkedAt, approval?.approvedAt) ||
      job.lastDate > usDate.format(new Date(job.checkedAt)) ||
      !validTime(observedAt) ||
      laterThan(job.checkedAt, observedAt)
    )
      blockers.push(key);
  }
  return { mode: 'synthetic', liveAccepted: false, blockers: [...new Set(blockers)] } as const;
}

export async function runTradingOrderJob(
  source: TradingControlSource,
  report: TradingReportSource,
  slot: Slot & { action: 'orders' },
  evidence: TradingTransitionEvidence | undefined,
  plan: ExecutionPlan,
  io: Parameters<typeof runTradingWithNotifications>[3],
  riskDay?: RiskDay,
): Promise<ExecutionResult[]> {
  if (slot.action !== 'orders') return [{ status: 'held', reason: 'wrong_job' }];
  const now = source.now();
  if (!currentTradingSlot(slot, now) || slot.date !== plan.day.date) {
    if (syntheticJob(slot) && validTime(now)) {
      const state = readTradingOwner(source.directory, source.scope);
      if (
        state.control.manual ||
        state.control.failures.length ||
        state.attempts.length ||
        state.mismatch ||
        riskDay
      )
        await monitorTradingNotifications(source, riskDay);
    }
    return [{ status: 'held', reason: 'outside_window' }];
  }
  let held: boolean;
  try {
    const assessment = assessTradingTransition(source, report, evidence);
    held = assessment.blockers.length > 0 || !isDeepStrictEqual(plan.scope, source.scope);
    if (held) recordTradingFailure(source, 'transition');
    else
      held = readTradingOwner(source.directory, source.scope).control.failures.includes(
        'transition',
      );
  } catch (error) {
    if (record(error) && error.errcode === 5) return [{ status: 'held', reason: 'owner_busy' }];
    throw error;
  }
  if (held) {
    await monitorTradingNotifications(source, riskDay);
    return [{ status: 'held', reason: 'transition' }];
  }
  const openingRisk = structuredClone(riskDay);
  const { current, original } = captureTradingSource(source);
  const { refresh, submit, authorize, supervision } = io;
  let snapshot: Awaited<ReturnType<typeof readTradingSnapshot>>;
  try {
    snapshot = await readTradingSnapshot(source, openingRisk);
  } catch {
    return [{ status: 'held', reason: 'account_unconfirmed' }];
  }
  if (
    !current() ||
    io.refresh !== refresh ||
    io.submit !== submit ||
    io.authorize !== authorize ||
    io.supervision !== supervision
  )
    return [{ status: 'held', reason: 'source_changed' }];
  return runTradingWithNotifications(source, plan, snapshot, {
    refresh,
    submit,
    supervision,
    riskDay: openingRisk,
    authorize: (attempt) => currentTradingSlot(slot, original.now()) && authorize(attempt),
  });
}
