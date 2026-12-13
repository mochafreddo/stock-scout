import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { usDate } from './toss-sessions.ts';
import { validTime } from './toss-values.ts';
import { reconcileTradingAccount, type TradingAccountSnapshot } from './trading-account.ts';
import type { TradingNotificationChannel } from './trading-notification.ts';
import type { cancelStoppedTradingBuys, TradingOwnerRecord } from './trading-order-owner.ts';
import { type RiskDay, type RiskScope, riskReset, simulateTradingRisk } from './trading-risk.ts';

export type TradingControlSource = {
  directory: string;
  scope: RiskScope;
  now: () => string;
  snapshot: () => TradingAccountSnapshot | Promise<TradingAccountSnapshot>;
  notificationChannel?: TradingNotificationChannel;
  cancel: Parameters<typeof cancelStoppedTradingBuys>[3]['cancel'];
};

export function captureTradingSource(source: TradingControlSource) {
  const { directory, scope, notificationChannel, now, snapshot, cancel } = source;
  const original = {
    directory,
    ...structuredClone({ scope, notificationChannel }),
    now,
    snapshot,
    cancel,
  };
  function current() {
    return (
      source.directory === directory &&
      source.now === now &&
      source.snapshot === snapshot &&
      source.cancel === cancel &&
      isDeepStrictEqual(source.scope, original.scope) &&
      isDeepStrictEqual(source.notificationChannel, original.notificationChannel)
    );
  }
  return { original, current };
}

export const recoveryEvidence = {
  notification: 'accepted',
  control: 'verified',
  records: 'verified',
  supervision: 'authenticated',
  transition: null,
} as const;

export type TradingFailure = keyof typeof recoveryEvidence;
export type TradingRecovery = Partial<Omit<typeof recoveryEvidence, 'transition'>>;

export type TradingControl = {
  failures: TradingFailure[];
  revision: string;
  manual: boolean;
  history: {
    action: 'stop' | 'resume' | 'failure' | 'recovery';
    failures?: TradingFailure[];
    at: string;
  }[];
};

export function verifyControl(control: TradingControl) {
  if (
    !control ||
    typeof control.manual !== 'boolean' ||
    typeof control.revision !== 'string' ||
    !/^[-a-f0-9]{36}$/.test(control.revision) ||
    !Array.isArray(control.failures) ||
    control.failures.some((f) => !Object.hasOwn(recoveryEvidence, f)) ||
    !Array.isArray(control.history)
  )
    throw new Error('control_unavailable');
}

export function dispatchStop({ manual, failures }: TradingControl) {
  if (manual) return 'emergency_stop';
  return failures.find((reason) => reason !== 'notification');
}

export function lossStop(stage: number) {
  if (stage === 30) return 'strategy_stop';
  if (stage === 20) return 'buy_stop';
  return null;
}

export type PendingRiskEvidence = { day: RiskDay; snapshot: TradingAccountSnapshot };

type RiskEntry = TradingOwnerRecord['journal']['entries'][number];
export type DeferredRiskDay = RiskEntry | { date: string; previous?: RiskEntry };

function observedEntry(
  scope: RiskScope,
  day: RiskDay,
  equity: bigint | undefined,
  previous?: RiskEntry,
) {
  if (
    equity === undefined ||
    !Array.isArray(day.flows) ||
    day.flows.some(
      (flow) => typeof flow?.beforeKrwE4 !== 'bigint' || typeof flow.amountKrwE4 !== 'bigint',
    )
  )
    return;
  let next: RiskEntry | undefined;
  try {
    next = simulateTradingRisk(scope, [day]).journal.entries[0];
  } catch (error) {
    if (error instanceof RangeError) return;
    throw error;
  }
  if (!next || next.equityKrwE4 !== String(equity)) return;
  if (!previous) return next;
  if (!isDeepStrictEqual(next.flows.slice(0, previous.flows.length), previous.flows)) return;
  if (previous.equityKrwE4 === next.equityKrwE4 && previous.flows.length === next.flows.length)
    return previous;
  next.intraday = [
    ...(previous.intraday ?? []),
    {
      equityKrwE4: previous.equityKrwE4,
      flowCount: previous.flows.length,
      review: previous.review,
    },
  ];
  return next;
}

export function monitorRisk(
  scope: RiskScope,
  state: TradingOwnerRecord,
  day: RiskDay,
  equity: bigint | undefined,
  at: string,
) {
  const { journal } = state;
  const waiting: DeferredRiskDay[] = state.deferredRisk ?? [];
  const last = journal.entries.at(-1);
  if (
    day.review ||
    day.accountId !== scope.accountId ||
    !validTime(at) ||
    day.date !== usDate.format(new Date(at)) ||
    day.date < (waiting.at(-1)?.date ?? journal.pendingDate ?? last?.date ?? '')
  )
    throw new Error('invalid_risk_day');
  if (journal.pendingDate && !waiting.length) waiting.push({ date: journal.pendingDate });
  if (last?.date === day.date) {
    const next = observedEntry(scope, day, equity, last);
    if (!next) {
      state.mismatch = true;
      return;
    }
    if (next === last) return;
    journal.entries[journal.entries.length - 1] = next;
  } else {
    const latest = waiting.at(-1);
    const sameDay = latest?.date === day.date ? latest : undefined;
    const previous = sameDay && ('flows' in sameDay ? sameDay : sameDay.previous);
    const next = observedEntry(scope, day, equity, previous);
    if (next && next === sameDay) return;
    if (sameDay) waiting.pop();
    waiting.push(next ?? { date: day.date, previous });
    commitObservations(state, waiting);
  }
  simulateTradingRisk(scope, [], journal);
  state.control.revision = randomUUID();
}

function commitObservations(state: TradingOwnerRecord, waiting: DeferredRiskDay[]) {
  let confirmed = 0;
  for (const item of waiting) {
    if (!('flows' in item)) break;
    state.journal.entries.push(item);
    confirmed++;
  }
  waiting.splice(0, confirmed);
  state.journal.pendingDate = waiting[0]?.date ?? null;
  if (waiting.length) state.deferredRisk = waiting;
  else delete state.deferredRisk;
}

export function reconcilePendingRisk(
  scope: RiskScope,
  state: TradingOwnerRecord,
  today: string,
  { day: prior, snapshot }: PendingRiskEvidence,
) {
  const { journal, deferredRisk: waiting } = state;
  const gap = waiting?.[0];
  const asOf = snapshot.cash.asOf;
  if (
    !waiting ||
    !gap ||
    'flows' in gap ||
    prior.review ||
    prior.date !== journal.pendingDate ||
    prior.date !== gap.date ||
    prior.date >= today ||
    !validTime(asOf) ||
    usDate.format(new Date(asOf)) !== prior.date
  )
    throw new Error('invalid_pending_day');
  const { allocation } = reconcileTradingAccount(
    { accountId: scope.accountId, snapshot, asOf },
    [],
    0n,
  );
  if (!allocation || allocation.blockedReason) throw new Error('invalid_pending_evidence');
  const recovered = observedEntry(scope, prior, allocation.equityKrwE4, gap.previous);
  if (!recovered) throw new Error('invalid_pending_evidence');
  waiting[0] = recovered;
  commitObservations(state, waiting);
  simulateTradingRisk(scope, [], journal);
  state.control.revision = randomUUID();
}

export function controlStatus(
  scope: RiskScope,
  { control, attempts, mismatch, asOf, journal, notifications }: TradingOwnerRecord,
) {
  const risk = simulateTradingRisk(scope, [], journal);
  const stop = lossStop(risk.stage);
  const last = journal.entries.at(-1);
  const reasons: string[] = [];
  if (control.manual) reasons.push('emergency_stop');
  reasons.push(...control.failures);
  const notice = notifications?.immediate;
  if (notice?.status === 'pending' || notice?.status === 'sending')
    reasons.push('notification_pending');
  if (stop) reasons.push(stop);
  if (journal.pendingDate) reasons.push('risk_unconfirmed');
  if (mismatch) reasons.push('reconciliation_required');
  if (attempts.some((a) => a.receipt.status === 'acceptance_unknown'))
    reasons.push('broker_confirmation_required');
  return {
    revision: control.revision,
    reasons,
    stage: risk.stage,
    reset: last && risk.currentStage >= 20 ? riskReset(scope, last.equityKrwE4) : null,
    reviews: risk.history.flatMap(({ review, reviewResult }) => {
      if (!review) return [];
      const { date, stage, causeReviewed, validityReviewed, revalidated, reset, userApproved } =
        review;
      return [
        {
          date,
          stage,
          causeReviewed,
          validityReviewed,
          revalidated,
          reset,
          userApproved,
          result: reviewResult,
        },
      ];
    }),
    reconciledAt: mismatch ? null : (asOf ?? null),
    orders: attempts.map(({ listingId, order, receipt, progress, cancellation }) => ({
      listingId,
      side: order.side,
      status: receipt.status,
      progress,
      cancellation,
    })),
    history: control.history,
    ...(notice && {
      notification: {
        at: notice.at,
        reasons: notice.reasons,
        delivery: notice.status === 'sending' ? ('unknown' as const) : notice.status,
        receipt: 'unconfirmed' as const,
      },
    }),
  };
}

function approveLoss(
  scope: RiskScope,
  state: TradingOwnerRecord,
  form: URLSearchParams,
  at: string,
) {
  const { journal } = state;
  const last = journal.entries.at(-1);
  if (
    !last ||
    last.review ||
    journal.pendingDate ||
    last.date !== usDate.format(new Date(at)) ||
    state.attempts.some((a) => a.receipt.status === 'acceptance_unknown')
  )
    return false;
  const { stage, currentStage } = simulateTradingRisk(scope, [], journal);
  if (stage !== 20 && stage !== 30) return false;
  const reset = currentStage >= 20;
  if (form.get('action') !== (reset ? 'approve_reset' : 'approve_loss')) return false;
  const required = [];
  if (stage === 20) required.push('causeReviewed', 'validityReviewed');
  if (stage === 30 || reset) required.push('revalidated');
  if (form.size !== 2 + required.length || required.some((key) => form.get(key) !== 'yes'))
    return false;
  last.review = {
    accountId: scope.accountId,
    strategyVersion: scope.strategyVersion,
    date: last.date,
    stage,
    userApproved: true,
    causeReviewed: form.has('causeReviewed'),
    validityReviewed: form.has('validityReviewed'),
    revalidated: form.has('revalidated'),
    ...(reset ? { reset: riskReset(scope, last.equityKrwE4) } : {}),
  };
  const result = simulateTradingRisk(scope, [], journal).history.at(-1)?.reviewResult;
  return result === 'resumed' || result === 'reset';
}

export function applyControl(
  scope: RiskScope,
  state: TradingOwnerRecord,
  form: URLSearchParams,
  at: string,
) {
  const { control } = state;
  const action = form.get('action');
  if (!validTime(at)) return false;
  if (action === 'stop' || action === 'resume') {
    if (form.size !== 2 || (action === 'resume' && !control.manual)) return false;
    control.manual = action === 'stop';
    if (control.manual) state.mismatch = true;
    control.history.push({ action, at });
  } else if (!approveLoss(scope, state, form, at)) return false;
  control.revision = randomUUID();
  return true;
}
