import { isDeepStrictEqual } from 'node:util';
import {
  captureTradingSource,
  type PendingRiskEvidence,
  type TradingControlSource,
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
  const { original, current } = captureTradingSource(source);
  const delivery = await deliverTradingImmediateNotification(original);
  if (delivery?.status === 'accepted' && delivery.needsRecovery && current())
    await recoverTradingControl(source, delivery.revision, { notification: 'accepted' });
  return delivery?.status ?? null;
}

export async function monitorTradingNotifications(
  source: TradingControlSource,
  riskDay?: RiskDay,
  pending?: PendingRiskEvidence,
) {
  const { current } = captureTradingSource(source);
  let status: TradingNotificationDelivery | null = null;
  try {
    await monitorTradingControl(source, riskDay, pending);
  } finally {
    if (current()) status = await flushTradingNotifications(source);
  }
  return status;
}

export async function runTradingWithNotifications(
  source: TradingControlSource,
  plan: Parameters<typeof runTradingOwner>[1],
  snapshot: Parameters<typeof runTradingOwner>[2],
  io: Omit<Parameters<typeof runTradingOwner>[3], 'now'>,
) {
  const { original, current } = captureTradingSource(source);
  if (!isDeepStrictEqual(original.scope, plan.scope))
    throw new Error('notification_scope_mismatch');
  if (!readTradingOwner(original.directory, original.scope).notifications)
    throw new Error('notifications_unavailable');
  const opening = structuredClone({ plan, snapshot, riskDay: io.riskDay });
  const { refresh, authorize, submit, supervision } = io;
  function unchanged() {
    return (
      current() &&
      io.refresh === refresh &&
      io.authorize === authorize &&
      io.submit === submit &&
      io.supervision === supervision &&
      isDeepStrictEqual(plan.scope, original.scope)
    );
  }
  await flushTradingNotifications(source);
  if (!unchanged()) throw new Error('source_changed');
  try {
    return await runTradingOwner(original.directory, opening.plan, opening.snapshot, {
      now: original.now,
      riskDay: opening.riskDay,
      supervision,
      async refresh(listingId) {
        if (!unchanged()) return { hold: 'source_changed' };
        const check = await refresh(listingId);
        return unchanged() ? check : { hold: 'source_changed' };
      },
      authorize: (attempt) => unchanged() && authorize(attempt) === true && unchanged(),
      submit,
    });
  } finally {
    if (current()) await flushTradingNotifications(source);
  }
}

export async function recoverTradingNotifications(source: TradingControlSource) {
  const { original, current } = captureTradingSource(source);
  const delivery = await deliverTradingImmediateNotification(original, true);
  if (delivery?.status !== 'accepted' || !current()) return false;
  return recoverTradingControl(source, delivery.revision, { notification: 'accepted' });
}
