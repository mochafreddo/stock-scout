import { validTime } from './toss-values.ts';
import type { TradingNotificationDelivery } from './trading-notification.ts';
import type { TradingOwnerRecord } from './trading-order-owner.ts';
import { type RiskScope, simulateTradingRisk } from './trading-risk.ts';

type Reason =
  | 'account_fault'
  | 'order_fault'
  | 'risk_changed'
  | 'control_stopped'
  | 'control_resumed'
  | 'control_fault'
  | 'channel_outage';

type Immediate = {
  at: string;
  reasons: Reason[];
  probe?: true;
} & (
  | { status: Exclude<TradingNotificationDelivery, 'accepted'> | 'pending' | 'sending' | 'outage' }
  | { status: 'accepted'; revision: string; target: string }
);

export type TradingNotifications = {
  daily: Record<
    string,
    {
      at: string;
      completedAt?: string;
      report: string;
      target: string;
      status: TradingNotificationDelivery;
    }
  >;
  observed: {
    accountFault: boolean;
    orderFaults: string[];
    manual: boolean;
    failures: string;
    risk: { stage: number; crossings: number; unconfirmed: boolean };
  };
  immediate?: Immediate;
  immediateHistory?: (Pick<Immediate, 'at' | 'reasons' | 'probe'> & {
    status: 'accepted' | 'rejected' | 'unknown' | 'interrupted';
  })[];
};

export function newTradingNotifications(): TradingNotifications {
  return {
    daily: {},
    observed: {
      accountFault: false,
      orderFaults: [],
      manual: false,
      failures: '',
      risk: { stage: 0, crossings: 0, unconfirmed: false },
    },
  };
}

export function observeTradingNotifications(
  scope: RiskScope,
  state: TradingOwnerRecord,
  notices: TradingNotifications,
) {
  const previous = notices.observed;
  const assessment = simulateTradingRisk(scope, [], state.journal);
  const current = {
    accountFault: state.control.manual && !previous.manual ? previous.accountFault : state.mismatch,
    orderFaults: state.attempts.flatMap(({ order, receipt, cancellation, progress }) => {
      const faults: string[] = [];
      const id = order.clientOrderId;
      if (receipt.status === 'acceptance_unknown' || receipt.status === 'rejected')
        faults.push(`${id}:submission`);
      if (progress?.status === 'REJECTED') faults.push(`${id}:execution`);
      if (cancellation?.status === 'unknown' || cancellation?.status === 'rejected')
        faults.push(`${id}:cancellation`);
      return faults;
    }),
    manual: state.control.manual,
    failures: state.control.failures
      .filter((reason) => reason !== 'notification')
      .sort()
      .join(','),
    risk: {
      stage: assessment.stage,
      crossings: assessment.thresholdEvents.length,
      unconfirmed: state.journal.pendingDate !== null,
    },
  };
  const reasons: Reason[] = [];
  if (current.accountFault && !previous.accountFault) reasons.push('account_fault');
  const observedFaults = new Set(previous.orderFaults);
  if (current.orderFaults.some((fault) => !observedFaults.has(fault))) reasons.push('order_fault');
  if (current.failures !== previous.failures) reasons.push('control_fault');
  if (current.manual !== previous.manual)
    reasons.push(current.manual ? 'control_stopped' : 'control_resumed');
  if (
    current.risk.stage !== previous.risk.stage ||
    current.risk.crossings > (previous.risk.crossings ?? 0) ||
    current.risk.unconfirmed !== previous.risk.unconfirmed
  )
    reasons.push('risk_changed');
  notices.observed = current;
  return reasons;
}

export function archiveTradingImmediateAttempt(notices: TradingNotifications) {
  const last = notices.immediate;
  if (
    !last ||
    last.status === 'pending' ||
    last.status === 'outage' ||
    last.status === 'unapproved'
  )
    return;
  const { at, reasons, status, probe } = last;
  notices.immediateHistory ??= [];
  notices.immediateHistory.push({
    at,
    reasons,
    status: status === 'sending' ? 'interrupted' : status,
    ...(probe && { probe }),
  });
}

export function queueTradingNotification(
  notices: TradingNotifications,
  reasons: Reason[],
  at: string,
) {
  if (!validTime(at)) throw new Error('invalid_notification_time');
  const last = notices.immediate;
  if (last?.status === 'pending') reasons = [...new Set([...last.reasons, ...reasons])];
  archiveTradingImmediateAttempt(notices);
  const notice = { status: 'pending', at, reasons } as const;
  notices.immediate = notice;
  return notice;
}

export function tradingNotificationHold(state: TradingOwnerRecord) {
  const status = state.notifications?.immediate?.status;
  return (
    status === 'pending' || status === 'sending' || state.control.failures.includes('notification')
  );
}
