import assert from 'node:assert/strict';
import {
  adjudicateTradingStrategy,
  createTradingAdjudication,
  registerTradingCandidate,
} from '../scripts/trading-adjudication.ts';
import { syntheticBacktestInput } from '../scripts/trading-backtest-example.ts';
import { createTradingForward, runTradingForwardDay } from '../scripts/trading-forward.ts';
import { freezeTradingStrategies } from '../scripts/trading-strategy.ts';
import { runTradingReportJob } from '../scripts/trading-transition.ts';
import { handoff, runtime } from './trading-runtime-fixture.mjs';

const through = '2025-06-30';
export const strategy = freezeTradingStrategies({
  from: '2024-07-01',
  through: '2025-09-30',
  decisionDates: [through, '2025-09-30'],
  evaluation: 'return_improvement',
  research: [],
})[2];

function schedule(first, last, n) {
  const start = Date.parse(first);
  return Array.from({ length: n }, (_, i) =>
    new Date(start + Math.floor((i * (Date.parse(last) - start)) / (n - 1) / 86400000) * 86400000)
      .toISOString()
      .slice(0, 10),
  );
}

export function qualify(directory, forward, accountId) {
  const {
    costs,
    benchmark,
    days: [example],
  } = syntheticBacktestInput();
  const dates = [
    ...schedule(strategy.from, '2024-12-31', 40),
    ...schedule('2025-01-01', through, 20),
  ];
  const plan = {
    source: 'synthetic',
    accountId,
    strategy,
    initialKrw: '1300000',
    cashUsdCents: '100000',
    dates: dates.slice(40),
  };
  createTradingAdjudication(directory, accountId);
  createTradingForward(forward, plan);
  registerTradingCandidate(directory, accountId, forward, {
    dates,
    initialUsdCents: 100000n,
    costs,
    benchmark: {
      ...benchmark,
      validFrom: strategy.from,
      validThrough: strategy.through,
      availableAt: '2024-01-01T13:00:00Z',
    },
  });
  const history = schedule('2024-03-03', '2024-06-30', 120);
  const days = dates.map((date, i) => {
    const day = structuredClone(example);
    const asOf = `${date}T13:45:00Z`;
    const session = {
      startTime: `${date}T13:30:00Z`,
      endTime: `${date}T20:00:00Z`,
      availableAt: asOf,
    };
    Object.assign(day.frame, { date, asOf, session });
    day.availableAt = asOf;
    const fill = i % 2 ? '101' : '99';
    for (const row of day.frame.listings) {
      const stock = row.symbol === 'A';
      const price = stock ? fill : '20';
      row.bars.forEach((bar, j) => {
        const date = history[j];
        Object.assign(bar, {
          date,
          timestamp: `${date}T12:00:00Z`,
          availableAt: asOf,
          closePrice: !stock ? '20' : j !== 119 ? '100' : i % 2 ? '99' : '101',
        });
      });
      const obs = { availableAt: asOf, sourceTime: asOf };
      row.execution.session = session;
      Object.assign(row.execution.price, obs, { price });
      Object.assign(row.execution.quote, obs, { bid: price, ask: price });
      Object.assign(row.execution.conditions, obs, { orderableUntil: `${date}T19:00:00Z` });
    }
    history.shift();
    history.push(date);
    if (i >= 40)
      runTradingForwardDay(forward, plan, {
        date,
        observedAt: asOf,
        frame: day.frame,
        paused: false,
        fillBps: { 'NYSE:A:US0123456789': 10000 },
        valuation: {
          krwPerUsdHundredths: '130000',
          cashTransferUsdCents: '0',
          marksUsd: { 'NYSE:A:US0123456789': fill },
        },
      });
    return day;
  });
  const result = adjudicateTradingStrategy(directory, accountId, strategy.version, through, days);
  assert.equal(result.status, 'passed', result.reason);
}

export async function transition(source, report, date) {
  const slot = {
    date,
    action: 'orders',
    mode: 'synthetic',
    trigger: 'scheduled',
    opensAt: `${date}T13:45:00Z`,
    closesAt: `${date}T13:50:00Z`,
  };
  const forward = {
    source: 'synthetic',
    accountId: source.scope.accountId,
    strategy,
    initialKrw: '1000000',
    cashUsdCents: '100000',
    dates: [date],
  };
  createTradingForward(report.directory, forward);
  runTradingForwardDay(report.directory, forward, {
    date,
    observedAt: `${date}T13:40:00Z`,
    frame: null,
    paused: false,
    valuation: { krwPerUsdHundredths: '100000', cashTransferUsdCents: '0', marksUsd: {} },
    fillBps: {},
  });
  const early = { ...source, now: () => `${date}T13:44:00Z` };
  assert.equal(
    await runTradingReportJob(early, report, { ...slot, opensAt: early.now(), action: 'daily' }),
    'accepted',
  );
  const version = 'a'.repeat(40);
  const old = {
    scheduled: 'stopped',
    manual: 'stopped',
    direct: 'stopped',
    bootEnabled: false,
    lastDate: date,
    inFlight: 0,
    lastDelivery: 'accepted',
    checkedAt: `${date}T13:44:03Z`,
  };
  const recipient = source.notificationChannel.recipient;
  const evidence = {
    mode: 'synthetic',
    version,
    observedAt: `${date}T13:44:04Z`,
    runtime: runtime(source.scope, version, `${date}T13:44:04Z`),
    configuration: 'verified',
    schedule: 'verified',
    permissions: 'verified',
    stateIsolation: 'verified',
    authoritySeparation: 'verified',
    authenticationOwner: 'oci',
    rateOwner: 'oci',
    mac: 'clear',
    dot: 'clear',
    mcp: 'clear',
    protectedAccess: 'verified',
    receipt: { date, recipient, confirmedAt: `${date}T13:44:01Z` },
    approval: {
      action: 'approve_transition',
      ...handoff(date),
      accountId: source.scope.accountId,
      strategyVersion: strategy.version,
      recipient,
      version,
      approvedAt: `${date}T13:44:02Z`,
    },
    investmentReport: { ...old },
    candidateAlert: { ...old },
  };
  return { slot, evidence };
}
