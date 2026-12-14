export function handoff(date) {
  const nextDate = { '2025-09-30': '2025-10-01', '2025-09-02': '2025-09-03' }[date];
  if (!nextDate) throw new Error('Missing synthetic handoff date');
  return {
    lastDates: { investmentReport: date, candidateAlert: date },
    nextDate,
    timezone: 'Asia/Seoul',
  };
}

export function runtime(scope, version, observedAt) {
  const date = observedAt.slice(0, 10);
  const { nextDate, timezone } = handoff(date);
  const route = {
    host: 'oci',
    instance: 'primary',
    client: 'client-a',
    tossState: 'shared-toss',
    attempts: 'order-owner',
    version,
    node: process.versions.node,
  };
  return {
    accountId: scope.accountId,
    strategyVersion: scope.strategyVersion,
    observedAt,
    calendar: [
      { date, open: true },
      { date: nextDate, open: true },
    ],
    timer: {
      firstDate: nextDate,
      timezone,
      active: true,
      enabled: true,
      persistent: false,
    },
    scheduled: { ...route },
    manual: { ...route },
    paper: { state: 'simulation', credential: 'test-key' },
    live: { state: 'production', credential: 'live-key' },
    orderUser: 'trader',
    report: { user: 'reader', orderKey: false, writeAttempts: false },
    alert: { user: 'sender', orderKey: false, writeAttempts: false },
    mac: { scheduled: 'stopped', manual: 'blocked', tokenRefresh: 'stopped', inFlight: 0 },
    dot: { scheduled: 'stopped', direct: 'blocked', inFlight: 0 },
    mcp: { connected: false, toolAccess: 'blocked', inFlight: 0 },
  };
}
