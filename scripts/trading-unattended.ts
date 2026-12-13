import { hash } from 'node:crypto';
import { laterThan, positiveDecimal, validTime } from './toss-values.ts';
import { controlStatus } from './trading-control.ts';
import { approvedTradingNotificationTarget } from './trading-notification.ts';
import type { TradingOwnerRecord } from './trading-order-owner.ts';
import type { SupervisionContext, supervisionStatus } from './trading-supervision.ts';

type Limits = ReturnType<typeof supervisionStatus>;
export type UnattendedEvidence = Partial<{
  mode: 'synthetic';
  binding: string;
  fault: 'passed';
  restart: 'passed';
  dedup: 'passed';
  phone: { stopAt: string; resumeAt: string };
  receipt: { recipient: string; confirmedAt: string };
  blockers: string[];
  checkedAt: string;
}>;
export type UnattendedApproval = { at: string; target: string };

function fingerprint(value: unknown) {
  return hash('sha256', JSON.stringify(value));
}

function follows(time: unknown, earlier: unknown) {
  return validTime(time) && validTime(earlier) && laterThan(time, earlier);
}

export function unattendedStatus(
  context: SupervisionContext,
  state: TradingOwnerRecord,
  limits: Limits,
) {
  const { control, settings } = context;
  const now = control.now();
  const proof = settings.unattended;
  const { phone, receipt, checkedAt, blockers } = proof ?? {};
  let completedAfterCheck = false;
  const { supervision } = state;
  const sessions = new Map<string, string>();
  const missing: string[] = [];
  if (!limits.approved) missing.push('limited');
  if (supervision?.approvals.at(-1)?.terms === limits.binding && validTime(now)) {
    for (const { completed, date } of supervision.starts) {
      if (
        !completed ||
        completed.activation !== supervision.approvals.length ||
        laterThan(completed.at, now)
      )
        continue;
      sessions.set(completed.sessionKey, date);
      completedAfterCheck ||= follows(completed.at, checkedAt);
    }
  }
  const dates = [...new Set(sessions.values())];
  if (dates.length < 20) missing.push('sessions');
  const fills = [];
  for (const side of ['BUY', 'SELL'] as const) {
    const attempt = state.attempts.find(
      (row) =>
        sessions.has(row.sessionKey) &&
        row.order.side === side &&
        row.receipt.status === 'accepted' &&
        positiveDecimal(row.progress?.filledQuantity),
    );
    if (attempt?.progress)
      fills.push({
        date: sessions.get(attempt.sessionKey),
        side,
        listingId: attempt.listingId,
        quantity: attempt.progress.filledQuantity,
      });
    else missing.push(side.toLowerCase());
  }
  if (proof?.mode !== 'synthetic' || proof.binding !== limits.binding) missing.push('scope');
  for (const key of ['fault', 'restart', 'dedup'] as const)
    if (proof?.[key] !== 'passed') missing.push(key);
  const recipient = approvedTradingNotificationTarget(control.notificationChannel, 'immediate');
  const target = fingerprint([
    limits.binding,
    supervision?.approvals.length,
    dates,
    fills,
    recipient,
    proof,
  ]);
  const approval = supervision?.unattended?.at(-1);
  const approved =
    limits.approved &&
    approval?.target === target &&
    validTime(approval.at) &&
    !laterThan(approval.at, now);
  if (!approved) {
    const history = state.control.history;
    if (
      !validTime(phone?.stopAt) ||
      follows(limits.approvedAt, phone.stopAt) ||
      history.findLast((event) => event.action === 'stop')?.at !== phone.stopAt
    )
      missing.push('phone_stop');
    if (
      !phone ||
      !follows(phone.resumeAt, phone.stopAt) ||
      history.findLast((event) => event.action === 'resume')?.at !== phone.resumeAt
    )
      missing.push('phone_resume');
    const notice = state.notifications?.immediate;
    if (
      !recipient ||
      receipt?.recipient !== recipient.recipient ||
      notice?.status !== 'accepted' ||
      notice.target !== fingerprint(recipient) ||
      !notice.reasons.includes('control_resumed') ||
      follows(phone?.resumeAt, notice.at) ||
      !follows(receipt.confirmedAt, notice.at) ||
      !follows(receipt.confirmedAt, phone?.resumeAt)
    )
      missing.push('receipt');
    if (
      !validTime(checkedAt) ||
      !follows(checkedAt, receipt?.confirmedAt) ||
      !validTime(now) ||
      laterThan(checkedAt, now) ||
      completedAfterCheck
    )
      missing.push('checkedAt');
  }
  if (
    !Array.isArray(blockers) ||
    blockers.length ||
    controlStatus(control.scope, state).reasons.length ||
    limits.exceeded
  )
    missing.push('blockers');
  return {
    dates,
    fills,
    recipient: recipient?.recipient,
    missing,
    liveAccepted: false,
    target,
    approved,
    approvedAt: approval?.at,
    checkedAt: validTime(checkedAt) ? checkedAt : undefined,
  };
}
