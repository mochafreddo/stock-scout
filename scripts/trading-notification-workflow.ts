import { isDeepStrictEqual } from 'node:util';
import {
  type PendingRiskEvidence,
  type TradingControlSource,
  tradingSourceIdentity,
} from './trading-control.ts';
import type { TradingNotificationDelivery } from './trading-notification.ts';
import {
  deliverTradingImmediateNotification,
  monitorTradingControl,
  readTradingOwner,
  recoverTradingControl,
  runTradingOwner,
} from './trading-order-owner.ts';

import type { RiskDay } from './trading-risk.ts';

export { notifyTradingDaily } from './trading-order-owner.ts';

export async function flushTradingNotifications(source: TradingControlSource) {
  const delivery = await deliverTradingImmediateNotification(source);
  if (delivery?.status === 'accepted' && delivery.needsRecovery)
    await recoverTradingControl(source, delivery.revision, { notification: 'accepted' });
  return delivery?.status ?? null;
}

export async function monitorTradingNotifications(
  source: TradingControlSource,
  riskDay?: RiskDay,
  pending?: PendingRiskEvidence,
) {
  const identity = structuredClone(tradingSourceIdentity(source));
  let status: TradingNotificationDelivery | null = null;
  try {
    await monitorTradingControl(source, riskDay, pending);
  } finally {
    if (isDeepStrictEqual(tradingSourceIdentity(source), identity))
      status = await flushTradingNotifications(source);
  }
  return status;
}

export async function runTradingWithNotifications(
  source: TradingControlSource,
  plan: Parameters<typeof runTradingOwner>[1],
  snapshot: Parameters<typeof runTradingOwner>[2],
  io: Omit<Parameters<typeof runTradingOwner>[3], 'now'>,
) {
  if (!isDeepStrictEqual(source.scope, plan.scope)) throw new Error('notification_scope_mismatch');
  if (!readTradingOwner(source.directory, source.scope).notifications)
    throw new Error('notifications_unavailable');
  await flushTradingNotifications(source);
  try {
    return await runTradingOwner(source.directory, plan, snapshot, { ...io, now: source.now });
  } finally {
    await flushTradingNotifications(source);
  }
}

export async function recoverTradingNotifications(source: TradingControlSource) {
  const delivery = await deliverTradingImmediateNotification(source, true);
  if (delivery?.status !== 'accepted') return false;
  return recoverTradingControl(source, delivery.revision, { notification: 'accepted' });
}
