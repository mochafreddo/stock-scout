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

export function tradingSourceIdentity({
  directory,
  scope,
  notificationChannel,
}: TradingControlSource) {
  return { directory, scope, notificationChannel };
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

export function monitorRisk(
  scope: RiskScope,
  state: TradingOwnerRecord,
  day: RiskDay,
  equity: bigint | undefined,
  at: string,
  pending?: PendingRiskEvidence,
) {
  if (
    day.review ||
    day.accountId !== scope.accountId ||
    !validTime(at) ||
    day.date !== usDate.format(new Date(at))
  )
    throw new Error('invalid_risk_day');
  if (pending) {
    const { day: prior, snapshot } = pending;
    const asOf = snapshot.cash.asOf;
    if (
      prior.review ||
      prior.date !== state.journal.pendingDate ||
      prior.date >= day.date ||
      !validTime(asOf) ||
      usDate.format(new Date(asOf)) !== prior.date
    )
      throw new Error('invalid_pending_day');
    const { allocation } = reconcileTradingAccount(
      { accountId: scope.accountId, snapshot, asOf },
      [],
      0n,
    );
    const recovered = simulateTradingRisk(scope, [prior], state.journal);
    if (
      !allocation ||
      allocation.blockedReason ||
      recovered.blockedReason ||
      recovered.journal.entries.at(-1)?.equityKrwE4 !== String(allocation.equityKrwE4)
    )
      throw new Error('invalid_pending_evidence');
    state.journal = recovered.journal;
  } else if (state.journal.pendingDate && state.journal.pendingDate < day.date) return;
  const previous = state.journal.entries.at(-1);
  if (previous?.date === day.date) {
    const base = { ...state.journal, entries: state.journal.entries.slice(0, -1) };
    const repeated = simulateTradingRisk(scope, [day], base);
    const next = repeated.journal.entries.at(-1);
    if (
      repeated.blockedReason ||
      !next ||
      next.equityKrwE4 !== String(equity) ||
      !isDeepStrictEqual(next.flows.slice(0, previous.flows.length), previous.flows)
    ) {
      state.mismatch = true;
      return;
    }
    if (previous.equityKrwE4 === next.equityKrwE4 && previous.flows.length === next.flows.length)
      return;
    next.intraday = [
      ...(previous.intraday ?? []),
      {
        equityKrwE4: previous.equityKrwE4,
        flowCount: previous.flows.length,
        review: previous.review,
      },
    ];
    simulateTradingRisk(scope, [], repeated.journal);
    state.journal = repeated.journal;
    state.control.revision = randomUUID();
    return;
  }
  const { journal, blockedReason } = simulateTradingRisk(scope, [day], state.journal);
  if (
    blockedReason ||
    equity === undefined ||
    journal.entries.at(-1)?.equityKrwE4 !== String(equity)
  ) {
    state.journal.pendingDate = day.date;
  } else {
    state.journal = journal;
  }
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
