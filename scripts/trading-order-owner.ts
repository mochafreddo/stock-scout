import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { privateStateDirectory } from './candidate-telegram.ts';
import { usDate } from './toss-sessions.ts';
import { record as isRecord, laterThan, nonblankText, validTime } from './toss-values.ts';
import type { TradingAccountSnapshot } from './trading-account.ts';
import {
  applyControl,
  captureTradingSource,
  controlStatus,
  type DeferredRiskDay,
  dispatchStop,
  lossStop,
  monitorRisk,
  type PendingRiskEvidence,
  reconcilePendingRisk,
  recoveryEvidence,
  type TradingControl,
  type TradingControlSource,
  type TradingFailure,
  type TradingRecovery,
  verifyControl,
} from './trading-control.ts';
import {
  type ExecutionAttempt,
  type ExecutionCheck,
  type ExecutionOwner,
  type ExecutionPlan,
  type ExecutionResult,
  executeTradingSession,
} from './trading-execution.ts';
import {
  approvedTradingNotificationTarget,
  sendTradingNotification,
} from './trading-notification.ts';
import {
  archiveTradingImmediateAttempt,
  newTradingNotifications,
  observeTradingNotifications,
  queueTradingNotification,
  type TradingNotifications,
  tradingNotificationHold,
} from './trading-notification-state.ts';
import {
  confirmedEnd,
  type OrderProgress,
  type OwnerBalances,
  reconcileOwnerRecord,
} from './trading-order-owner-reconciliation.ts';
import { type TransitionRecoveryProof, transitionRecoveryBlockers } from './trading-recovery.ts';
import { readTradingReport, type TradingReportSource } from './trading-report.ts';
import {
  type RiskDay,
  type RiskJournal,
  type RiskScope,
  simulateTradingRisk,
} from './trading-risk.ts';
import {
  applySupervision,
  type SupervisedDispatch,
  type SupervisionContext,
  type SupervisionRecord,
  supervisionHold,
} from './trading-supervision.ts';

export type CancellationReason = 'buy_stop' | 'strategy_stop' | 'emergency_stop';
type Cancellation = {
  reason: CancellationReason;
  asOf: string;
  remainingPrincipal: string;
  status: 'unknown' | 'accepted' | 'rejected';
};
type Receipt = Awaited<ReturnType<ExecutionOwner['submit']>>;
export type TradingOwnerRecord = {
  supervision?: SupervisionRecord;
  control: TradingControl;
  notifications?: TradingNotifications;
  journal: RiskJournal;
  deferredRisk?: DeferredRiskDay[];
  balances?: OwnerBalances;
  asOf?: string;
  mismatch: boolean;
  sessions: string[];
  attempts: (ExecutionAttempt & {
    receipt: Receipt | { status: 'not_sent' };
    progress?: OrderProgress;
    cancellation?: Cancellation;
  })[];
};

function digest(data: string) {
  return createHash('sha256').update(data).digest('hex');
}

function openRecord(
  directory: string,
  scope: RiskScope,
  initial?: RiskJournal,
  options?: { notifications?: boolean; supervision?: boolean },
) {
  if (!privateStateDirectory(directory)) throw new Error('owner_unavailable');
  const path = join(directory, `orders-${digest(scope.accountId)}.sqlite`);
  if (initial) closeSync(openSync(path, 'wx', 0o600));
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o777) !== 0o600
  )
    throw new Error('owner_unavailable');
  // Simultaneous BEGINs can both return SQLITE_BUSY while upgrading transient read locks.
  const db = new DatabaseSync(path, { timeout: 50 });
  try {
    db.exec('PRAGMA synchronous=EXTRA; BEGIN EXCLUSIVE; PRAGMA locking_mode=EXCLUSIVE; COMMIT;');
    if (initial) {
      db.exec(
        'CREATE TABLE owner(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL, checksum TEXT NOT NULL)',
      );
      const data = JSON.stringify({
        control: { revision: randomUUID(), manual: false, failures: [], history: [] },
        journal: initial,
        ...(options?.notifications && { notifications: newTradingNotifications() }),
        ...(options?.supervision && { supervision: { approvals: [], starts: [] } }),
        sessions: [],
        attempts: [],
        mismatch: false,
      });
      db.prepare('INSERT INTO owner VALUES (1,?,?)').run(data, digest(data));
      const parent = openSync(directory, constants.O_DIRECTORY | constants.O_RDONLY);
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    }
    const row = db.prepare('SELECT * FROM owner WHERE id=1').get();
    if (typeof row?.data !== 'string' || digest(row.data) !== row.checksum)
      throw new Error('owner_unavailable');
    const state: TradingOwnerRecord = JSON.parse(row.data);
    if (
      !state.journal ||
      !Array.isArray(state.sessions) ||
      !Array.isArray(state.attempts) ||
      typeof state.mismatch !== 'boolean'
    )
      throw new Error('owner_unavailable');
    verifyControl(state.control);
    let savedMismatch = state.mismatch;
    const assessment = simulateTradingRisk(scope, [], state.journal);
    const observed = state.notifications?.observed.risk;
    if (observed && observed.crossings === undefined)
      observed.crossings = assessment.thresholdEvents.length;
    function verify() {
      const current = lstatSync(path);
      if (
        !privateStateDirectory(directory) ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.nlink !== 1 ||
        current.mode !== stat.mode ||
        current.uid !== stat.uid
      )
        throw new Error('owner_unavailable');
    }
    return {
      state,
      verify,
      save(at?: string) {
        verify();
        if (state.control.manual && state.mismatch !== savedMismatch)
          state.control.revision = randomUUID();
        const notices = state.notifications;
        if (notices && at !== undefined) {
          const reasons = observeTradingNotifications(scope, state, notices);
          if (reasons.length) {
            if (notices.immediate?.status === 'sending')
              markFailure(state.control, 'notification', at);
            else state.control.revision = randomUUID();
            queueTradingNotification(notices, reasons, at);
          }
        }
        const data = JSON.stringify(state);
        if (
          db.prepare('UPDATE owner SET data=?, checksum=? WHERE id=1').run(data, digest(data))
            .changes !== 1
        )
          throw new Error('owner_unavailable');
        savedMismatch = state.mismatch;
      },
      close() {
        if (db.isOpen) db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function initializeTradingOwner(
  directory: string,
  scope: RiskScope,
  journal: RiskJournal,
  options?: { notifications?: boolean; supervision?: boolean },
) {
  simulateTradingRisk(scope, [], journal);
  openRecord(directory, scope, journal, options).close();
}

export function readTradingOwner(directory: string, scope: RiskScope) {
  const record = openRecord(directory, scope);
  record.close();
  return { ...record.state, immediateNotification: notification(record.state) };
}

function markFailure(control: TradingControl, reason: TradingFailure, at: string) {
  if (!validTime(at) || !Object.hasOwn(recoveryEvidence, reason))
    throw new Error('invalid_failure');
  if (!control.failures.includes(reason)) control.failures.push(reason);
  control.history.push({ action: 'failure', failures: [reason], at });
  control.revision = randomUUID();
}

export function submitTradingSupervision(
  context: SupervisionContext,
  form: URLSearchParams,
  unattended = false,
) {
  const { directory, scope } = context.control;
  const record = openRecord(directory, scope);
  try {
    const { state } = record;
    if (dispatchStop(state.control)) return false;
    const id = applySupervision(context, form, state, unattended);
    if (!id) return false;
    state.control.revision = randomUUID();
    record.save();
    return id;
  } finally {
    record.close();
  }
}

export function submitTradingControl(
  source: TradingControlSource,
  form: URLSearchParams,
  snapshot?: TradingAccountSnapshot,
  displayedStops?: ReadonlyMap<string, string>,
) {
  const record = openRecord(source.directory, source.scope);
  try {
    const at = source.now();
    const { state } = record;
    const action = form.get('action');
    const revision = form.get('revision');
    if (!revision) return false;
    if (action === 'stop' && displayedStops) {
      if (displayedStops.get(revision) !== source.scope.strategyVersion) return false;
    } else if (revision !== state.control.revision) return false;
    if (action === 'approve_reset' || action === 'approve_loss') {
      if (!snapshot) return false;
      const equity = reconcileOwnerRecord(state, snapshot, at);
      if (equity === undefined || String(equity) !== state.journal.entries.at(-1)?.equityKrwE4) {
        state.mismatch = true;
        record.save(at);
        return false;
      }
    }
    const previous = structuredClone({
      control: state.control,
      journal: state.journal,
      mismatch: state.mismatch,
      notifications: state.notifications,
    });
    if (!applyControl(source.scope, state, form, at)) return false;
    try {
      record.save(at);
    } catch (error) {
      Object.assign(state, previous);
      markFailure(state.control, 'records', at);
      record.save(at);
      throw error;
    }
    return true;
  } finally {
    record.close();
  }
}

export function expireTradingControlHistory(
  source: Pick<TradingControlSource, 'directory' | 'scope' | 'now'>,
  before: string,
) {
  const now = source.now();
  if (!validTime(before) || !validTime(now) || laterThan(before, now))
    throw new Error('invalid_cutoff');
  const record = openRecord(source.directory, source.scope);
  try {
    const { control } = record.state;
    control.history = control.history.filter((row) => !laterThan(before, row.at));
    record.save();
  } finally {
    record.close();
  }
}

export function recordTradingFailure(
  source: Pick<TradingControlSource, 'directory' | 'scope' | 'now'>,
  reason: TradingFailure,
) {
  const record = openRecord(source.directory, source.scope);
  try {
    const { control } = record.state;
    const at = source.now();
    markFailure(control, reason, at);
    record.save(at);
    return control.revision;
  } finally {
    record.close();
  }
}

export function recordTradingNotificationOutage(source: TradingControlSource) {
  const record = openRecord(source.directory, source.scope);
  try {
    const { notifications, control } = record.state;
    if (!notifications) throw new Error('notifications_unavailable');
    const at = source.now();
    const notice = queueTradingNotification(notifications, ['channel_outage'], at);
    notifications.immediate = { ...notice, status: 'outage' };
    markFailure(control, 'notification', at);
    record.save();
  } finally {
    record.close();
  }
}

type DailySource = Pick<
  TradingControlSource,
  'directory' | 'scope' | 'notificationChannel' | 'now'
>;

function dailyReport(source: DailySource, report: TradingReportSource, date: string, at: string) {
  const day = readTradingReport(report, source.scope, at).days.find((entry) => entry.date === date);
  if (!day?.evidence) return null;
  return digest(JSON.stringify([report.directory, day]));
}

export async function notifyTradingDaily(
  source: DailySource,
  report: TradingReportSource,
  date: string,
  eligible?: (at: string) => boolean,
) {
  function current(time: string) {
    return (
      validTime(time) && usDate.format(new Date(time)) === date && (!eligible || eligible(time))
    );
  }
  const { directory, scope } = source;
  const at = source.now();
  if (!current(at)) return null;
  const fingerprint = dailyReport(source, report, date, at);
  if (!fingerprint) return null;
  if (!approvedTradingNotificationTarget(source.notificationChannel, 'daily')) return 'unapproved';
  const target = notificationTarget(source, 'daily');
  const record = openRecord(directory, scope);
  try {
    const daily = record.state.notifications?.daily;
    if (!daily) throw new Error('notifications_unavailable');
    if (Object.hasOwn(daily, date)) return null;
    daily[date] = { at, target, report: fingerprint, status: 'unknown' };
    record.save();
  } finally {
    record.close();
  }
  const now = source.now();
  if (!current(now) || laterThan(at, now) || notificationTarget(source, 'daily') !== target)
    return null;
  const status = await sendTradingNotification(source.notificationChannel, 'daily');
  const completedAt = source.now();
  if (!validTime(completedAt) || laterThan(now, completedAt)) return 'unknown';
  const completion = openRecord(directory, scope);
  try {
    const attempt = completion.state.notifications?.daily[date];
    if (!attempt || attempt.at !== at || attempt.target !== target || attempt.status !== 'unknown')
      throw new Error('daily_attempt_unavailable');
    attempt.status = status;
    attempt.completedAt = completedAt;
    completion.save();
    return status;
  } finally {
    completion.close();
  }
}

export function verifyTradingDaily(
  source: DailySource,
  report: TradingReportSource,
  date: string,
  at: string,
  owner: TradingOwnerRecord = readTradingOwner(source.directory, source.scope),
) {
  const { notifications } = owner;
  const attempt = notifications?.daily[date];
  const delivery =
    attempt?.status === 'accepted' && attempt.target === notificationTarget(source, 'daily')
      ? attempt.completedAt
      : null;
  try {
    const fingerprint = dailyReport(source, report, date, at);
    return { delivery, generated: fingerprint !== null && fingerprint === attempt?.report };
  } catch {
    return { delivery, generated: false };
  }
}

function notificationTarget(source: DailySource, kind: 'immediate' | 'daily' = 'immediate') {
  return digest(
    JSON.stringify(approvedTradingNotificationTarget(source.notificationChannel, kind)),
  );
}

export async function deliverTradingImmediateNotification(
  source: TradingControlSource,
  recovery = false,
) {
  const record = openRecord(source.directory, source.scope);
  try {
    const { notifications, control } = record.state;
    const notice = notifications?.immediate;
    if (!notifications || !notice) return null;
    const wasInterrupted = notice.status === 'sending';
    if (
      notice.status !== 'pending' &&
      (!recovery || (!wasInterrupted && !control.failures.includes('notification')))
    )
      return null;
    const at = source.now();
    if (!validTime(at)) throw new Error('invalid_notification_time');
    if (wasInterrupted) markFailure(control, 'notification', at);
    const attempt = {
      at,
      reasons: notice.reasons,
      ...(notice.status !== 'pending' && { probe: true as const }),
    };
    archiveTradingImmediateAttempt(notifications);
    notifications.immediate = { ...attempt, status: 'sending' };
    control.revision = randomUUID();
    record.save();
    const target = notificationTarget(source);
    const status = await sendTradingNotification(source.notificationChannel, 'immediate');
    const needsRecovery = control.failures.includes('notification');
    if (status === 'accepted') {
      notifications.immediate = {
        ...attempt,
        status,
        revision: control.revision,
        target,
      };
    } else {
      notifications.immediate = { ...attempt, status };
      markFailure(control, 'notification', at);
    }
    record.save();
    return { status, revision: control.revision, needsRecovery };
  } finally {
    record.close();
  }
}

export async function recoverTradingControl(
  source: TradingControlSource,
  revision: string,
  evidence: TradingRecovery,
  proof?: TransitionRecoveryProof,
) {
  const { original, current } = captureTradingSource(source);
  const { directory, scope } = original;
  const supplied = structuredClone({ proof, evidence });
  if (
    (!proof?.facts || !proof.reportSource || !proof.approval) &&
    readTradingOwner(directory, scope).control.failures.includes('transition')
  )
    return false;
  const snapshot = await readTradingSnapshot(original);
  if (!current() || !isDeepStrictEqual({ proof, evidence }, supplied)) return false;
  const record = openRecord(directory, scope);
  try {
    const { state } = record;
    const { control, journal } = state;
    if (
      revision !== control.revision ||
      !control.failures.length ||
      control.failures.some(
        (reason) => reason !== 'transition' && evidence[reason] !== recoveryEvidence[reason],
      ) ||
      (state.notifications &&
        control.failures.includes('notification') &&
        (state.notifications.immediate?.status !== 'accepted' ||
          state.notifications.immediate.revision !== revision ||
          state.notifications.immediate.target !== notificationTarget(original)))
    )
      return false;
    const at = original.now();
    if (!current()) return false;
    if (
      control.failures.includes('transition') &&
      (!proof || transitionRecoveryBlockers(original, state, proof, at).length)
    )
      return false;
    reconcileOwnerRecord(state, snapshot, at);
    const recovered =
      !notification(state) &&
      !control.manual &&
      journal.pendingDate === null &&
      simulateTradingRisk(scope, [], journal).stage < 20;
    if (recovered) {
      control.history.push({ action: 'recovery', failures: control.failures, at });
      control.failures = [];
      control.revision = randomUUID();
    }
    record.save(at);
    return recovered;
  } finally {
    record.close();
  }
}

function recordAccountFault(directory: string, scope: RiskScope, at: string, day?: RiskDay) {
  const record = openRecord(directory, scope);
  try {
    record.state.mismatch = true;
    if (
      day &&
      !day.review &&
      day.accountId === scope.accountId &&
      validTime(at) &&
      day.date === usDate.format(new Date(at)) &&
      (!record.state.asOf || !laterThan(record.state.asOf, at))
    )
      monitorRisk(scope, record.state, day, undefined, at);
    record.save(at);
  } finally {
    record.close();
  }
}

export async function readTradingSnapshot(source: TradingControlSource, riskDay?: RiskDay) {
  const { original, current } = captureTradingSource(source);
  const day = structuredClone(riskDay);
  let snapshot: TradingAccountSnapshot;
  try {
    snapshot = await original.snapshot();
  } catch (error) {
    recordAccountFault(original.directory, original.scope, original.now(), day);
    await deliverTradingImmediateNotification(original);
    throw error;
  }
  if (!current()) throw new Error('source_changed');
  return snapshot;
}

export async function monitorTradingControl(
  source: TradingControlSource,
  riskDay?: RiskDay,
  pending?: PendingRiskEvidence,
) {
  const { original, current } = captureTradingSource(source);
  const { directory, scope, now, cancel } = original;
  const evidence = structuredClone({ riskDay, pending });
  const input = await readTradingSnapshot(original, evidence.riskDay);
  if (!current()) throw new Error('source_changed');
  return cancelStoppedTradingBuys(directory, scope, input, {
    now,
    cancel,
    ...evidence,
    stopReason(state) {
      if (!current()) return null;
      if (state.control.manual) return 'emergency_stop';
      return lossStop(simulateTradingRisk(scope, [], state.journal).stage);
    },
  });
}

export function reconcileTradingOwner(
  directory: string,
  scope: RiskScope,
  snapshot: TradingAccountSnapshot,
  now: string,
) {
  const record = openRecord(directory, scope);
  try {
    reconcileOwnerRecord(record.state, snapshot, now);
    record.save(now);
    return { ...record.state, immediateNotification: notification(record.state) };
  } finally {
    record.close();
  }
}

export async function cancelStoppedTradingBuys(
  directory: string,
  scope: RiskScope,
  input: TradingAccountSnapshot,
  io: {
    now: () => string;
    riskDay?: RiskDay;
    pending?: PendingRiskEvidence;
    stopReason: (state: TradingOwnerRecord) => CancellationReason | null;
    cancel: (request: {
      accountId: string;
      orderId: string;
      remainingPrincipal: string;
    }) => Promise<unknown>;
  },
) {
  const record = openRecord(directory, scope);
  try {
    const { state } = record;
    const snapshot = structuredClone(input);
    const asOf = io.now();
    const equity = reconcileOwnerRecord(state, snapshot, asOf);
    if (io.pending && !io.riskDay) throw new Error('missing_current_day');
    if (io.riskDay) {
      monitorRisk(scope, state, io.riskDay, equity, asOf);
      if (io.pending) {
        record.save(asOf);
        reconcilePendingRisk(scope, state, io.riskDay.date, io.pending);
      }
    }
    record.save(asOf);
    if (state.mismatch) return { ...state, immediateNotification: notification(state) };
    for (const attempt of state.attempts) {
      const { receipt, order } = attempt;
      if (receipt.status !== 'accepted' || order.side !== 'BUY' || attempt.cancellation) continue;
      const { orderId } = receipt;
      const row = snapshot.orders.data.find((item) => item.orderId === orderId);
      if (
        row?.cancellable !== true ||
        !['PENDING', 'PARTIAL_FILLED'].includes(row.status) ||
        row.buyHold?.remainingPrincipal == null
      )
        continue;
      const { remainingPrincipal } = row.buyHold;
      const reason = io.stopReason(structuredClone(state));
      if (reason !== 'buy_stop' && reason !== 'strategy_stop' && reason !== 'emergency_stop') break;
      if (io.now() !== asOf) break;
      attempt.cancellation = { reason, asOf, remainingPrincipal, status: 'unknown' };
      record.save();
      let response: unknown;
      try {
        response = await io.cancel({
          accountId: state.journal.accountId,
          orderId,
          remainingPrincipal,
        });
      } catch {
        response = undefined;
      }
      if (
        isRecord(response) &&
        response.orderId === orderId &&
        (response.status === 'accepted' || response.status === 'rejected')
      ) {
        attempt.cancellation.status = response.status;
        record.save(asOf);
      } else if (state.notifications) record.save(asOf);
    }
    return { ...state, immediateNotification: notification(state) };
  } finally {
    record.close();
  }
}

function notification(state: TradingOwnerRecord) {
  if (state.attempts.some((row) => row.receipt.status === 'acceptance_unknown'))
    return 'broker_confirmation_required';
  if (state.mismatch) return 'reconciliation_required';
  return null;
}

type ExecutionIO = Pick<ExecutionOwner, 'now' | 'refresh' | 'authorize' | 'submit'> & {
  supervision?: SupervisedDispatch;
  riskDay?: RiskDay;
};

function verifiedRisk(
  plan: ExecutionPlan,
  state: TradingOwnerRecord,
  check: ExecutionCheck,
  equity: bigint,
) {
  const prior = state.journal;
  const { risk } = check;
  if (
    !risk ||
    risk.day.accountId !== plan.scope.accountId ||
    risk.day.date !== plan.day.date ||
    risk.journal.pendingDate !== null ||
    (prior.pendingDate !== null && prior.pendingDate !== risk.day.date)
  )
    return null;
  const previous = prior.entries.at(-1);
  const sameDay = previous?.date === risk.day.date;
  const base = sameDay ? { ...prior, entries: prior.entries.slice(0, -1) } : prior;
  if (!sameDay && risk.day.review) return null;
  const result = simulateTradingRisk(plan.scope, [risk.day], base);
  if (result.blockedReason || result.journal.entries.at(-1)?.equityKrwE4 !== String(equity))
    return null;
  const journal: RiskJournal = JSON.parse(JSON.stringify(result.journal));
  const supplied = JSON.parse(JSON.stringify(risk.journal));
  if (sameDay && isDeepStrictEqual(prior, supplied)) {
    const { intraday, ...last } = previous;
    if (!isDeepStrictEqual(last, journal.entries.at(-1))) return null;
    return prior;
  }
  if (!isDeepStrictEqual(journal, supplied) || risk.day.review) return null;
  if (!sameDay && prior.pendingDate === null) return journal;
  const reviewed = sameDay && previous.review;
  monitorRisk(plan.scope, state, risk.day, equity, check.asOf);
  if (state.mismatch || state.journal.pendingDate !== null || reviewed) return null;
  return state.journal;
}

export async function runTradingOwner(
  directory: string,
  input: ExecutionPlan,
  snapshot: TradingAccountSnapshot,
  io: ExecutionIO,
): Promise<ExecutionResult[]> {
  const plan = structuredClone(input);
  let record: ReturnType<typeof openRecord>;
  try {
    record = openRecord(directory, plan.scope);
  } catch (error) {
    return [
      {
        status: 'held',
        reason: isRecord(error) && error.errcode === 5 ? 'owner_busy' : 'record_failed',
      },
    ];
  }
  let { state } = record;
  let sessionKey: string | undefined;
  let independent = false;
  let pending: TradingOwnerRecord['attempts'][number] | undefined;
  try {
    const at = io.now();
    const openingEquity = reconcileOwnerRecord(state, snapshot, at);
    if (io.riskDay) monitorRisk(plan.scope, state, io.riskDay, openingEquity, at);
    record.save(at);
    const reason = dispatchStop(state.control) ?? notification(state);
    if (reason) return [{ status: 'held', reason }];
    if (state.journal.pendingDate && state.journal.pendingDate < plan.day.date)
      return [{ status: 'held', reason: 'risk_unconfirmed' }];
    function supervisionBlock() {
      const hold = supervisionHold(io.supervision, state, plan.scope, pending);
      if (hold === 'transition') {
        if (pending) pending.receipt = { status: 'not_sent' };
        const time = io.now();
        markFailure(state.control, hold, time);
        record.save(time);
      }
      return hold;
    }
    const hold = supervisionBlock();
    if (hold) return [{ status: 'held', reason: hold }];
    const result = await executeTradingSession(
      plan,
      {
        now: io.now,
        authorize(attempt) {
          if (io.authorize(attempt) !== true || dispatchStop(state.control)) return false;
          record.verify();
          return !supervisionBlock();
        },
        async refresh(listingId) {
          const revision = state.control.revision;
          record.close();
          let check: Awaited<ReturnType<ExecutionOwner['refresh']>>;
          try {
            check = await io.refresh(listingId);
          } catch {
            recordAccountFault(directory, plan.scope, io.now());
            return { hold: 'refresh_failed' };
          }
          if ('hold' in check) return check;
          try {
            record = openRecord(directory, plan.scope);
            state = record.state;
            const stop = dispatchStop(state.control);
            if (stop) return { hold: stop };
            if (state.control.revision !== revision) return { hold: 'control_changed' };
            if (state.sessions.at(-1) !== sessionKey) return { hold: 'session_claimed' };
            if (check.asOf !== io.now()) return { hold: 'time_unconfirmed' };
            const equity = reconcileOwnerRecord(state, check.snapshot, check.asOf);
            if (equity === undefined) {
              record.save(check.asOf);
              return { hold: 'reconciliation_required' };
            }
            const journal = verifiedRisk(plan, state, check, equity);
            if (!journal || !check.risk) {
              record.save(check.asOf);
              return { hold: 'risk_unconfirmed' };
            }
            const verified = {
              ...check,
              risk: { ...check.risk, journal: structuredClone(journal) },
            };
            if (!isDeepStrictEqual(state.journal, journal)) state.control.revision = randomUUID();
            state.journal = journal;
            record.save(check.asOf);
            if (
              tradingNotificationHold(state) &&
              (check.control === 'open' || check.control === 'buy_stop')
            )
              return { ...verified, control: 'reduce_only' };
            return verified;
          } catch {
            return { hold: 'record_failed' };
          }
        },
        reconciledEnd(orderId) {
          return state.attempts.some(
            ({ receipt, progress }) =>
              receipt.status === 'accepted' &&
              receipt.orderId === orderId &&
              progress &&
              confirmedEnd(progress.status),
          );
        },
        claimSession(key, verified) {
          if (state.sessions.includes(key)) return false;
          sessionKey = key;
          independent = verified;
          state.sessions.push(key);
          record.save();
          return true;
        },
        recordAttempt(attempt) {
          if (state.attempts.some((row) => row.order.clientOrderId === attempt.order.clientOrderId))
            return false;
          const entry = { ...attempt, receipt: { status: 'acceptance_unknown' as const } };
          state.attempts.push(entry);
          try {
            record.save();
            pending = entry;
            return true;
          } catch {
            return false;
          }
        },
        async submit(order) {
          const last = pending;
          if (!last || !isDeepStrictEqual(last.order, order)) throw new Error('owner_unavailable');
          pending = undefined;
          record.verify();
          try {
            const receipt = await io.submit(order);
            if (receipt.status === 'accepted') {
              const { orderId } = receipt;
              if (
                !nonblankText(orderId) ||
                state.attempts.some(
                  (row) => row.receipt.status === 'accepted' && row.receipt.orderId === orderId,
                ) ||
                state.balances?.otherOrders.some((row) => row.orderId === orderId)
              )
                return { status: 'acceptance_unknown' };
              last.receipt = { status: 'accepted', orderId };
              return last.receipt;
            }
            if (receipt.status === 'rejected' || receipt.status === 'invalid_input') {
              last.receipt = { status: receipt.status };
              return last.receipt;
            }
            return { status: 'acceptance_unknown' };
          } finally {
            if (state.notifications || last.receipt.status !== 'acceptance_unknown')
              record.save(io.now());
          }
        },
      },
      state.supervision ? plan.scope.strategyVersion : undefined,
    );
    if (pending) {
      pending.receipt = { status: 'not_sent' };
      record.save();
    }
    const { supervision } = state;
    const start = supervision?.starts.at(-1);
    if (
      supervision &&
      start &&
      !io.supervision?.unattended &&
      io.supervision?.id &&
      sessionKey &&
      independent &&
      state.journal.entries.at(-1)?.date === plan.day.date &&
      (result.length > 0 || state.journal.entries.at(-1)?.equityKrwE4 === String(openingEquity)) &&
      result.every((row) => row.status === 'accepted') &&
      !controlStatus(plan.scope, state).reasons.length &&
      !supervisionBlock()
    ) {
      start.completed = { at: io.now(), activation: supervision.approvals.length, sessionKey };
      record.save();
    }
    return result;
  } catch {
    return [{ status: 'held', reason: 'record_failed' }];
  } finally {
    record.close();
  }
}
