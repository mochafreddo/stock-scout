import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { privateStateDirectory } from './candidate-telegram.ts';
import { record as isRecord, laterThan, nonblankText, validTime } from './toss-values.ts';
import type { TradingAccountSnapshot } from './trading-account.ts';
import {
  applyControl,
  dispatchStop,
  lossStop,
  monitorRisk,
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
  type OrderProgress,
  type OwnerBalances,
  reconcileOwnerRecord,
} from './trading-order-owner-reconciliation.ts';
import {
  type RiskDay,
  type RiskJournal,
  type RiskScope,
  simulateTradingRisk,
} from './trading-risk.ts';

export type CancellationReason = 'buy_stop' | 'strategy_stop' | 'emergency_stop';
type Cancellation = {
  reason: CancellationReason;
  asOf: string;
  remainingPrincipal: string;
  status: 'unknown' | 'accepted' | 'rejected';
};
type Receipt = Awaited<ReturnType<ExecutionOwner['submit']>>;
export type TradingOwnerRecord = {
  control: TradingControl;
  journal: RiskJournal;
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

function openRecord(directory: string, scope: RiskScope, initial?: RiskJournal) {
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
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=EXTRA; BEGIN EXCLUSIVE; COMMIT;');
    if (initial) {
      db.exec(
        'CREATE TABLE owner(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL, checksum TEXT NOT NULL)',
      );
      const data = JSON.stringify({
        control: { revision: randomUUID(), manual: false, failures: [], history: [] },
        journal: initial,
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
    simulateTradingRisk(scope, [], state.journal);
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
      save() {
        verify();
        const data = JSON.stringify(state);
        if (
          db.prepare('UPDATE owner SET data=?, checksum=? WHERE id=1').run(data, digest(data))
            .changes !== 1
        )
          throw new Error('owner_unavailable');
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

export function initializeTradingOwner(directory: string, scope: RiskScope, journal: RiskJournal) {
  simulateTradingRisk(scope, [], journal);
  openRecord(directory, scope, journal).close();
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

export function submitTradingControl(
  source: TradingControlSource,
  form: URLSearchParams,
  snapshot?: TradingAccountSnapshot,
) {
  const record = openRecord(source.directory, source.scope);
  try {
    const at = source.now();
    const { state } = record;
    if (form.get('revision') !== state.control.revision) return false;
    const action = form.get('action');
    if (action === 'approve_reset' || action === 'approve_loss') {
      if (!snapshot) return false;
      const equity = reconcileOwnerRecord(state, snapshot, at);
      if (equity === undefined || String(equity) !== state.journal.entries.at(-1)?.equityKrwE4) {
        state.mismatch = true;
        record.save();
        return false;
      }
    }
    const previous = structuredClone({
      control: state.control,
      journal: state.journal,
      mismatch: state.mismatch,
    });
    if (!applyControl(source.scope, state, form, at)) return false;
    try {
      record.save();
    } catch (error) {
      Object.assign(state, previous);
      markFailure(state.control, 'records', at);
      record.save();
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
    markFailure(control, reason, source.now());
    record.save();
    return control.revision;
  } finally {
    record.close();
  }
}

export async function recoverTradingControl(
  source: TradingControlSource,
  revision: string,
  evidence: TradingRecovery,
) {
  const snapshot = await source.snapshot();
  const record = openRecord(source.directory, source.scope);
  try {
    const { state } = record;
    const { control, journal } = state;
    if (
      revision !== control.revision ||
      !control.failures.length ||
      control.failures.some((reason) => evidence[reason] !== recoveryEvidence[reason])
    )
      return false;
    const at = source.now();
    reconcileOwnerRecord(state, snapshot, at);
    const recovered =
      !notification(state) &&
      !control.manual &&
      journal.pendingDate === null &&
      simulateTradingRisk(source.scope, [], journal).stage < 20;
    if (recovered) {
      control.history.push({ action: 'recovery', failures: control.failures, at });
      control.failures = [];
      control.revision = randomUUID();
    }
    record.save();
    return recovered;
  } finally {
    record.close();
  }
}

export async function monitorTradingControl(source: TradingControlSource, riskDay?: RiskDay) {
  const { directory, scope, snapshot, now, cancel } = source;
  return cancelStoppedTradingBuys(directory, scope, await snapshot(), {
    now,
    cancel,
    riskDay,
    stopReason: (state) =>
      state.control.manual
        ? 'emergency_stop'
        : lossStop(simulateTradingRisk(scope, [], state.journal).stage),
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
    record.save();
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
    if (io.riskDay) monitorRisk(scope, state, io.riskDay, equity, asOf);
    record.save();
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
        continue;
      }
      if (
        isRecord(response) &&
        response.orderId === orderId &&
        (response.status === 'accepted' || response.status === 'rejected')
      ) {
        attempt.cancellation.status = response.status;
        record.save();
      }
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

type ExecutionIO = Pick<ExecutionOwner, 'now' | 'refresh' | 'authorize' | 'submit'>;

function verifiedRisk(
  plan: ExecutionPlan,
  prior: RiskJournal,
  check: ExecutionCheck,
  equity: bigint,
) {
  const { risk } = check;
  if (!risk || risk.day.date !== plan.day.date || risk.journal.pendingDate !== null) return null;
  const sameDay = prior.entries.at(-1)?.date === risk.day.date;
  const base = sameDay ? { ...prior, entries: prior.entries.slice(0, -1) } : prior;
  if (!sameDay && risk.day.review) return null;
  const result = simulateTradingRisk(plan.scope, [risk.day], base);
  if (result.blockedReason || result.journal.entries.at(-1)?.equityKrwE4 !== String(equity))
    return null;
  const journal: RiskJournal = JSON.parse(JSON.stringify(result.journal));
  if (sameDay && !isDeepStrictEqual(prior, journal)) return null;
  if (!isDeepStrictEqual(journal, JSON.parse(JSON.stringify(risk.journal)))) return null;
  return journal;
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
  let sessionKey: string;
  let pending: TradingOwnerRecord['attempts'][number] | undefined;
  try {
    reconcileOwnerRecord(state, snapshot, io.now());
    record.save();
    const reason = dispatchStop(state.control) ?? notification(state);
    if (reason) return [{ status: 'held', reason }];
    const result = await executeTradingSession(plan, {
      now: io.now,
      authorize(attempt) {
        if (io.authorize(attempt) !== true || dispatchStop(state.control)) return false;
        record.verify();
        return true;
      },
      async refresh(listingId) {
        const revision = state.control.revision;
        record.close();
        const check = await io.refresh(listingId);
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
            record.save();
            return { hold: 'reconciliation_required' };
          }
          const journal = verifiedRisk(plan, state.journal, check, equity);
          if (!journal) return { hold: 'risk_unconfirmed' };
          if (!isDeepStrictEqual(state.journal, journal)) state.control.revision = randomUUID();
          state.journal = journal;
          record.save();
          if (
            state.control.failures.includes('notification') &&
            (check.control === 'open' || check.control === 'buy_stop')
          )
            return { ...check, control: 'reduce_only' };
          return check;
        } catch {
          return { hold: 'record_failed' };
        }
      },
      claimSession(key) {
        if (state.sessions.includes(key)) return false;
        sessionKey = key;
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
        } else if (receipt.status === 'rejected' || receipt.status === 'invalid_input') {
          last.receipt = { status: receipt.status };
        } else return { status: 'acceptance_unknown' };
        record.save();
        return last.receipt;
      },
    });
    if (pending) {
      pending.receipt = { status: 'not_sent' };
      record.save();
    }
    return result;
  } catch {
    return [{ status: 'held', reason: 'record_failed' }];
  } finally {
    record.close();
  }
}
