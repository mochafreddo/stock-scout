import { isDeepStrictEqual } from 'node:util';
import { laterThan, validTime } from './toss-values.ts';
import {
  controlStatus,
  type TradingControlSource,
  type TradingRecovery,
} from './trading-control.ts';
import { readTradingOwner, recoverTradingControl } from './trading-order-owner.ts';
import type { TradingReportSource } from './trading-report.ts';
import type { RiskScope } from './trading-risk.ts';
import { cumulativeBuys } from './trading-supervision.ts';
import { assessTradingTransition, type TradingTransitionEvidence } from './trading-transition.ts';

type RecoveryApproval = {
  mode: 'synthetic';
  action: 'approve_transition_recovery';
  scope: RiskScope;
  revision: string;
  version: string;
  recipient: string;
  observedAt: string;
  approvedAt: string;
};

const freshnessSeconds = 300;

function fresh(observed: string | undefined, at: string) {
  return (
    validTime(observed) &&
    validTime(at) &&
    !laterThan(observed, at) &&
    !laterThan(at, observed, freshnessSeconds)
  );
}

function outcome(
  scope: RiskScope,
  state: ReturnType<typeof readTradingOwner>,
  outcome: 'held' | 'recovered' | 'no_transition_failure',
  blockers: string[],
) {
  const status = controlStatus(scope, state);
  return {
    mode: 'synthetic',
    outcome,
    blockers,
    revision: status.revision,
    restrictions: status.reasons,
    reconciledAt: state.immediateNotification ? null : status.reconciledAt,
    cumulativeBuys: cumulativeBuys(state),
  } as const;
}

export async function recoverTradingTransition(
  source: TradingControlSource,
  report: TradingReportSource,
  evidence: TradingTransitionEvidence = {},
  approval?: RecoveryApproval,
  otherFailures: Omit<TradingRecovery, 'transition'> = {},
) {
  const { directory, scope, notificationChannel } = structuredClone({
    directory: source.directory,
    scope: source.scope,
    notificationChannel: source.notificationChannel,
  });
  const read = () => readTradingOwner(directory, scope);
  const state = read();
  if (!state.control.failures.includes('transition'))
    return outcome(scope, state, 'no_transition_failure', []);
  const failure = state.control.history.findLast(
    (event) => event.action === 'failure' && event.failures?.includes('transition'),
  );
  const facts = structuredClone(evidence);
  const reportSource = structuredClone(report);
  const at = source.now();
  const checks = [
    facts.observedAt,
    facts.investmentReport?.checkedAt,
    facts.candidateAlert?.checkedAt,
  ];
  function healthy(time: string) {
    const failedAt = failure?.at;
    return (
      validTime(failedAt) &&
      checks.every((check) => validTime(check) && laterThan(check, failedAt) && fresh(check, time))
    );
  }

  const assessment = assessTradingTransition(
    { ...source, scope, notificationChannel, now: () => at },
    reportSource,
    facts,
    state,
  );
  const blockers = [...assessment.blockers];
  if (!healthy(at)) blockers.push('stale_checks');
  if (
    approval?.mode !== 'synthetic' ||
    approval.action !== 'approve_transition_recovery' ||
    approval.revision !== state.control.revision ||
    !isDeepStrictEqual(approval.scope, scope) ||
    approval.version !== facts.version ||
    approval.recipient !== facts.receipt?.recipient ||
    approval.observedAt !== facts.observedAt ||
    !validTime(facts.observedAt) ||
    !validTime(approval.approvedAt) ||
    !laterThan(approval.approvedAt, facts.observedAt) ||
    !fresh(approval.approvedAt, at)
  )
    blockers.push('recovery_approval');
  const priorNotice = state.notifications?.immediate?.status;
  if (priorNotice === 'pending' || priorNotice === 'sending') blockers.push('notification_pending');
  if (blockers.length) return outcome(scope, state, 'held', blockers);

  const approvedAt = approval?.approvedAt;
  const changed = new Error('recovery_evidence_changed');
  function currentTime() {
    const now = source.now();
    if (
      !healthy(now) ||
      !fresh(approvedAt, now) ||
      source.directory !== directory ||
      !isDeepStrictEqual(source.scope, scope) ||
      !isDeepStrictEqual(source.notificationChannel, notificationChannel) ||
      !isDeepStrictEqual(evidence, facts) ||
      !isDeepStrictEqual(report, reportSource)
    )
      throw changed;
    return now;
  }

  let recovered: boolean;
  try {
    recovered = await recoverTradingControl(
      {
        ...source,
        directory,
        scope,
        notificationChannel,
        now: currentTime,
        async snapshot() {
          const snapshot = await source.snapshot();
          const now = currentTime();
          const current = assessTradingTransition(
            { ...source, now: () => now },
            reportSource,
            facts,
            state,
          );
          if (current.blockers.length) throw changed;
          return snapshot;
        },
      },
      state.control.revision,
      { ...otherFailures, transition: 'user_approved' },
    );
  } catch (error) {
    if (error !== changed) throw error;
    return outcome(scope, read(), 'held', [changed.message]);
  }
  const after = read();
  if (recovered) return outcome(scope, after, 'recovered', []);
  return outcome(scope, after, 'held', ['owner_restricted']);
}
