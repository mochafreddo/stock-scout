import { isDeepStrictEqual } from 'node:util';
import { usDate } from './toss-sessions.ts';
import { validTime } from './toss-values.ts';
import type { TradingControlSource } from './trading-control.ts';
import {
  sendTradingNotification,
  type TradingNotificationDelivery,
} from './trading-notification.ts';
import {
  deliverTradingImmediateNotification,
  monitorTradingControl,
  readTradingOwner,
  recoverTradingControl,
  runTradingOwner,
} from './trading-order-owner.ts';
import { readTradingReport, type TradingReportSource } from './trading-report.ts';
import type { RiskDay } from './trading-risk.ts';

export async function flushTradingNotifications(source: TradingControlSource) {
  const delivery = await deliverTradingImmediateNotification(source);
  if (delivery?.status === 'accepted' && delivery.needsRecovery)
    await recoverTradingControl(source, delivery.revision, { notification: 'accepted' });
  return delivery?.status ?? null;
}

export async function monitorTradingNotifications(source: TradingControlSource, riskDay?: RiskDay) {
  let status: TradingNotificationDelivery | null = null;
  try {
    await monitorTradingControl(source, riskDay);
  } finally {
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

export async function notifyTradingDaily(
  source: Pick<TradingControlSource, 'scope' | 'now' | 'notificationChannel'>,
  report: TradingReportSource,
  date: string,
) {
  const at = source.now();
  if (!validTime(at) || usDate.format(new Date(at)) !== date) return null;
  const day = readTradingReport(report, source.scope, at).days.find((entry) => entry.date === date);
  if (!day?.evidence) return null;
  return sendTradingNotification(source.notificationChannel, 'daily');
}
