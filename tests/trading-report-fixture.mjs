import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTradingConsole } from '../scripts/trading-console.ts';
import { createTradingForward, runTradingForwardDay } from '../scripts/trading-forward.ts';
import { freezeTradingStrategies } from '../scripts/trading-strategy.ts';

export const dates = ['2025-09-26', '2025-09-29', '2025-09-30', '2025-10-01'];
export const strategies = freezeTradingStrategies({
  from: dates[0],
  through: '2026-09-30',
  decisionDates: ['2026-09-30'],
  evaluation: 'return_improvement',
  research: [],
});

export function start(t, strategy = strategies[2], overrides = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'trading-report-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const plan = {
    source: 'synthetic',
    strategy,
    accountId: 'private-synthetic-account',
    initialKrw: '1000000',
    cashUsdCents: '100000',
    dates,
    ...overrides,
  };
  createTradingForward(directory, plan);
  const config = { directory, retentionDays: 30 };
  const scope = { accountId: plan.accountId, strategyVersion: plan.strategy.version };
  return { directory, plan, config, scope };
}

export function day(date, overrides = {}) {
  const asOf = `${date}T13:45:00Z`;
  return {
    date,
    observedAt: asOf,
    frame: {
      date,
      asOf,
      universe: 'point_in_time',
      coverage: 'independent',
      session: {
        startTime: `${date}T13:30:00Z`,
        endTime: `${date}T20:00:00Z`,
        availableAt: asOf,
        source: 'synthetic',
      },
      listings: [],
      disclosures: [],
      reasons: [],
    },
    valuation: { krwPerUsdHundredths: '100000', cashTransferUsdCents: '0', marksUsd: {} },
    fillBps: {},
    paused: false,
    ...overrides,
  };
}

export async function openReport(
  t,
  directory,
  scope,
  alternatives = [],
  passphrase = randomBytes(24).toString('hex'),
) {
  const state = {
    ...scope,
    accountLabel: '모의 계좌 A',
    mode: 'paper',
    approvedStrategyVersion: null,
    supervision: 'not_required',
    restrictions: [],
  };
  const server = await startTradingConsole({
    passphrase,
    approvedAccountId: scope.accountId,
    readStatus: () => state,
    forwardReport: { directory, retentionDays: 3000, alternatives },
  });
  t.after(() => server[Symbol.asyncDispose]());
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { passphrase, state, origin, server };
}

export async function reportPhone(t, passphrase) {
  const primary = start(t, strategies[2], { reportRetentionDays: 3000 });
  const other = start(t, strategies[0], { reportRetentionDays: 3000 });
  for (const date of dates) {
    runTradingForwardDay(primary.directory, primary.plan, day(date));
    const alternative = day(date);
    alternative.valuation.krwPerUsdHundredths = '105000';
    runTradingForwardDay(other.directory, other.plan, alternative);
  }
  const app = await openReport(
    t,
    primary.directory,
    primary.scope,
    [{ directory: other.directory, strategyVersion: other.scope.strategyVersion }],
    passphrase,
  );
  return { ...app, primary, other };
}
