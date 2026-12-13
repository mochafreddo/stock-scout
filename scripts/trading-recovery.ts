import { isDeepStrictEqual } from 'node:util';
import { laterThan, validTime } from './toss-values.ts';
import {
  controlStatus,
  type TradingControlSource,
  type TradingRecovery,
} from './trading-control.ts';
import {
  readTradingOwner,
  recoverTradingControl,
  type TradingOwnerRecord,
} from './trading-order-owner.ts';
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

export type TransitionRecoveryProof = {
  facts: TradingTransitionEvidence;
  reportSource: TradingReportSource;
  approval?: RecoveryApproval;
};

export function transitionRecoveryBlockers(
  source: TradingControlSource,
  state: TradingOwnerRecord,
  { facts, reportSource, approval }: TransitionRecoveryProof,
  at: string,
) {
  const failure = state.control.history.findLast(
    (event) => event.action === 'failure' && event.failures?.includes('transition'),
  );
  const { scope } = source;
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
    { ...source, now: () => at },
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
  return blockers;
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
  const proof = structuredClone({ facts: evidence, reportSource: report, approval });
  const blockers = transitionRecoveryBlockers(source, state, proof, source.now());
  if (blockers.length) return outcome(scope, state, 'held', blockers);

  const supplied = { facts: evidence, reportSource: report, approval };
  const recovered = await recoverTradingControl(
    source,
    state.control.revision,
    otherFailures,
    supplied,
  );
  const after = read();
  if (recovered) return outcome(scope, after, 'recovered', []);
  if (
    source.directory !== directory ||
    !isDeepStrictEqual(source.scope, scope) ||
    !isDeepStrictEqual(source.notificationChannel, notificationChannel) ||
    !isDeepStrictEqual(supplied, proof) ||
    transitionRecoveryBlockers(source, state, proof, source.now()).length
  )
    return outcome(scope, after, 'held', ['recovery_evidence_changed']);
  return outcome(scope, after, 'held', ['owner_restricted']);
}
