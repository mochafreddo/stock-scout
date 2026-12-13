import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { nonblankText } from './toss-values.ts';
import { accountUnits } from './trading-account.ts';
import { readTradingAdjudication } from './trading-adjudication.ts';
import type { TradingControlSource } from './trading-control.ts';
import type { ExecutionAttempt } from './trading-execution.ts';
import type { TradingOwnerRecord } from './trading-order-owner.ts';
import type { TradingReportSource } from './trading-report.ts';
import { type RiskScope, riskReset, simulateTradingRisk } from './trading-risk.ts';
import {
  assessTradingTransition,
  currentTradingSlot,
  type runTradingOrderJob,
  type TradingTransitionEvidence,
} from './trading-transition.ts';
import {
  type UnattendedApproval,
  type UnattendedEvidence,
  unattendedStatus,
} from './trading-unattended.ts';

export type SupervisionSettings = {
  unattended?: UnattendedEvidence;
  slot: Parameters<typeof runTradingOrderJob>[2];
  evidence: TradingTransitionEvidence;
  buyCapUsdCents: string;
  sellListingIds: string[];
};
export type SupervisionContext = {
  control: TradingControlSource;
  report: TradingReportSource;
  adjudicationDirectory: string;
  settings: SupervisionSettings;
};
type Start = {
  completed?: { at: string; activation: number; sessionKey: string };
  proof: string;
  at: string;
  date: string;
  target: string;
};
export type SupervisionRecord = {
  unattended?: UnattendedApproval[];
  approvals: { at: string; terms: string; buyCapUsdCents: string }[];
  starts: Start[];
};

function fingerprint(input: unknown) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function cumulativeBuys(state: TradingOwnerRecord) {
  let spent = 0n;
  let reserved = 0n;
  for (const { order, progress, receipt, feeUsdCents } of state.attempts) {
    if (
      order.side !== 'BUY' ||
      receipt.status === 'not_sent' ||
      receipt.status === 'invalid_input' ||
      receipt.status === 'rejected'
    )
      continue;
    if (progress) {
      spent += BigInt(progress.filledUsdCents) + BigInt(progress.feeUsdCents);
      reserved += accountUnits(progress.reservedUsdCents ?? '', 0);
    } else {
      reserved += accountUnits(order.orderAmount, 2) + accountUnits(feeUsdCents ?? '', 0);
    }
  }
  const cap = state.supervision?.approvals.at(-1)?.buyCapUsdCents ?? '0';
  const balance = BigInt(cap) - spent - reserved;
  return {
    approvedCapUsdCents: cap,
    spentUsdCents: String(spent),
    reservedUsdCents: String(reserved),
    remainingUsdCents: String(balance > 0n ? balance : 0n),
    exceeded: balance < 0n,
  };
}

export function supervisionStatus(context: SupervisionContext, state: TradingOwnerRecord) {
  const { control, report, adjudicationDirectory, settings } = context;
  const { scope } = control;
  const { accountId, strategyVersion, initialKrw, annualVolatilityLimit } = scope;
  const { evidence, buyCapUsdCents, sellListingIds, slot } = settings;
  const review = readTradingAdjudication(adjudicationDirectory, accountId);
  const verdict = review.results.find((row) => row.version === strategyVersion);
  const transition = assessTradingTransition(control, report, evidence, state);
  const risk =
    simulateTradingRisk(scope, [], state.journal).history.findLast((row) => row.review?.reset)
      ?.review?.reset ?? riskReset(scope, String(initialKrw * 10000n));
  const validCap = typeof buyCapUsdCents === 'string' && /^[1-9]\d*$/.test(buyCapUsdCents);
  const validSales = Array.isArray(sellListingIds) && sellListingIds.every(nonblankText);
  const validRisk =
    annualVolatilityLimit === undefined ||
    (Number.isFinite(annualVolatilityLimit) && annualVolatilityLimit >= 0);
  const terms = {
    initialKrw: String(initialKrw),
    annualVolatilityLimit: validRisk ? annualVolatilityLimit : undefined,
    risk,
    buyCapUsdCents: validCap ? buyCapUsdCents : '0',
    sellListingIds: validSales ? sellListingIds : [],
    manual: (state.balances?.approvals ?? []).map(({ listingId, quantity }) => ({
      listingId,
      quantity,
    })),
  };
  const binding = fingerprint([
    accountId,
    strategyVersion,
    evidence.version,
    state.balances?.approvals,
    terms,
  ]);
  const target = fingerprint([
    binding,
    state.supervision?.approvals.length,
    slot.date,
    slot.opensAt,
    slot.closesAt,
  ]);
  const eligible = Boolean(
    state.supervision &&
      state.notifications &&
      state.balances &&
      !state.mismatch &&
      review.adopted === strategyVersion &&
      verdict?.status === 'passed' &&
      verdict.asOf &&
      verdict.asOf < slot.date &&
      transition.blockers.length === 0 &&
      slot.action === 'orders' &&
      currentTradingSlot(slot, control.now()) &&
      validCap &&
      validSales &&
      validRisk,
  );
  const approval = state.supervision?.approvals.at(-1);
  return {
    ...terms,
    ...cumulativeBuys(state),
    date: slot.date,
    target,
    binding,
    eligible,
    transitionBlocked: transition.blockers.length > 0,
    approved: eligible && approval?.terms === binding,
    approvedAt: approval?.at,
    startedAt: state.supervision?.starts.at(-1)?.at,
  };
}

export function applySupervision(
  context: SupervisionContext,
  form: URLSearchParams,
  state: TradingOwnerRecord,
  unattended: boolean,
) {
  const { supervision } = state;
  if (!supervision || form.size !== 3 || form.get('revision') !== state.control.revision)
    return false;
  const limits = supervisionStatus(context, state);
  const { eligible, target, binding, approved, buyCapUsdCents, date } = limits;
  if (!eligible) return false;
  const at = context.control.now();
  if (!currentTradingSlot(context.settings.slot, at)) return false;
  if (unattended) {
    const status = unattendedStatus(context, state, limits);
    if (
      form.get('action') !== 'approve_unattended' ||
      status.approved ||
      status.missing.length ||
      form.get('target') !== status.target
    )
      return false;
    supervision.unattended ??= [];
    supervision.unattended.push({ at, target: status.target });
    return true;
  }
  if (form.get('target') !== target) return false;
  if (form.get('action') === 'activate' && !approved) {
    supervision.approvals.push({ terms: binding, buyCapUsdCents, at });
    return true;
  }
  if (form.get('action') !== 'start' || !approved) return false;
  const id = randomUUID();
  supervision.starts.push({ proof: fingerprint(id), at, target, date });
  return id;
}

export type SupervisedDispatch = { context: SupervisionContext } & (
  | { unattended?: false; id?: string; connected: (id: string) => boolean }
  | { unattended: true; available: () => boolean }
);

export function currentStart(state: TradingOwnerRecord, target: string, id?: string) {
  const start = state.supervision?.starts.at(-1);
  return !!id && start?.target === target && start.proof === fingerprint(id);
}

export function supervisionHold(
  dispatch: SupervisedDispatch | undefined,
  state: TradingOwnerRecord,
  scope: RiskScope,
  attempt?: ExecutionAttempt,
) {
  if (!state.supervision) return dispatch ? 'supervision' : null;
  if (!dispatch?.context || !isDeepStrictEqual(dispatch.context.control.scope, scope))
    return 'supervision';
  const current = supervisionStatus(dispatch.context, state);
  if (current.transitionBlocked) return 'transition';
  if (!current.approved) return 'supervision';
  if (attempt?.order.side === 'SELL' && !current.sellListingIds.includes(attempt.listingId))
    return 'supervision';
  if (attempt?.order.side === 'BUY' && current.exceeded) return 'supervision';
  if (dispatch.unattended) {
    return unattendedStatus(dispatch.context, state, current).approved &&
      dispatch.available() === true
      ? null
      : 'unattended';
  }
  if (!dispatch.id || !currentStart(state, current.target, dispatch.id)) return 'supervision';
  return dispatch.connected(dispatch.id) === true ? null : 'supervision';
}
