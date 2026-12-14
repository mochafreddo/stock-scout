import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

import {
  expireTradingForwardReports,
  readTradingForward,
  runTradingForwardDay,
} from '../scripts/trading-forward.ts';
import { readTradingReport } from '../scripts/trading-report.ts';
import { dates, day, openReport, start, strategies } from './trading-report-fixture.mjs';

test('daily reports distinguish normal no-signal, missing market or account data and separate AI failure', (t) => {
  const { directory, plan, config, scope } = start(t);
  runTradingForwardDay(directory, plan, day(dates[0]));
  runTradingForwardDay(directory, plan, day(dates[1], { frame: null }));
  runTradingForwardDay(directory, plan, day(dates[2], { valuation: null }));
  const before = readTradingForward(directory);
  const options = {
    ...config,
    ai: [{ ...scope, date: dates[0], observedAt: '2025-09-26T17:00:00Z', status: 'failed' }],
  };
  const read = () => readTradingReport(options, scope, '2025-10-01T23:00:00Z');
  const report = read();
  assert.deepEqual(
    report.days.map(({ status, account, ai }) => [status, account, ai]),
    [
      ['no_signal', 'measured', 'failed'],
      ['missing_data', 'measured', 'unknown'],
      ['account_missing', 'unavailable', 'unknown'],
      ['missing_record', 'unknown', 'unknown'],
    ],
  );
  assert.deepEqual(read(), report);
  assert.deepEqual(readTradingForward(directory), before);
});

test('monthly marks measure compounded KRW performance net of cash transfers', (t) => {
  const { directory, plan, config, scope } = start(t);
  for (const [i, [rate, transfer]] of [
    ['100000', '0'],
    ['110000', '10000'],
    ['99000', '0'],
    ['100000', '0'],
  ].entries()) {
    runTradingForwardDay(
      directory,
      plan,
      day(dates[i], {
        valuation: {
          krwPerUsdHundredths: rate,
          cashTransferUsdCents: transfer,
          marksUsd: {},
        },
      }),
    );
  }
  const report = readTradingReport(config, scope, '2025-10-01T23:00:00Z');
  const [sep, oct] = report.months;
  assert.equal(sep.period, '2025-09');
  assert.equal(sep.plannedDays, 3);
  assert.equal(sep.observedDays, 3);
  assert.deepEqual(sep.performance, {
    status: 'measured',
    openingDate: null,
    valuationThrough: '2025-09-30',
    pnlKrwE4: '-210000000',
    returnBps: -100,
    maxDrawdownBps: 1000,
  });
  assert.equal(oct.period, '2025-10');
  assert.equal(oct.performance.openingDate, '2025-09-30');
  assert.equal(oct.performance.returnBps, 101);
  const limited = readTradingReport({ ...config, retentionDays: 1 }, scope, '2025-10-01T23:00:00Z');
  assert.deepEqual(
    limited.days.map(({ date }) => date),
    ['2025-10-01'],
  );
  assert.deepEqual(limited.months[0].performance, {
    status: 'unknown',
    reason: 'opening_unavailable',
  });
});

test('quarterly reports compare matching forward periods and keep unavailable evidence explicit', (t) => {
  const primary = start(t);
  const alternate = start(t, strategies[0]);
  const unrelated = start(t, strategies[1], { accountId: 'out-of-scope' });
  for (const date of dates) {
    runTradingForwardDay(primary.directory, primary.plan, day(date));
    runTradingForwardDay(
      alternate.directory,
      alternate.plan,
      day(date, {
        valuation: { krwPerUsdHundredths: '105000', cashTransferUsdCents: '0', marksUsd: {} },
      }),
    );
  }
  const result = readTradingReport(
    {
      ...primary.config,
      alternatives: [
        { directory: alternate.directory, strategyVersion: alternate.scope.strategyVersion },
        { directory: unrelated.directory, strategyVersion: unrelated.scope.strategyVersion },
      ],
    },
    primary.scope,
    '2025-10-01T23:00:00Z',
  );
  const [q3, q4] = result.quarters;
  assert.equal(q3.period, '2025-Q3');
  assert.equal(q3.performance.returnBps, 0);
  assert.deepEqual(
    q3.alternatives.map(({ status }) => status),
    ['compared', 'unknown'],
  );
  assert.equal(q3.alternatives[0].returnDifferenceBps, 500);
  assert.equal(q3.alternatives[1].reason, 'source_unavailable');
  assert.equal(q3.benchmark, 'unknown');
  assert.equal(q3.switchCosts, 'unknown');
  assert.equal(q4.alternatives[0].returnDifferenceBps, 0);
  assert.doesNotMatch(JSON.stringify(result), /private-synthetic-account|out-of-scope/);
});

test('the loopback console requires authentication and current account and version for reports', async (t) => {
  const { directory, plan, scope } = start(t);
  runTradingForwardDay(directory, plan, day(dates[0]));
  const { passphrase, state, origin } = await openReport(t, directory, scope);
  assert.equal((await fetch(`${origin}/reports.json`)).status, 401);
  const anonymous = await fetch(`${origin}/reports/${dates[0]}`);
  assert.doesNotMatch(await anonymous.text(), /no_signal|private-synthetic-account/);
  const session = await fetch(`${origin}/session`, {
    method: 'POST',
    headers: { origin },
    body: new URLSearchParams({ password: passphrase }),
    redirect: 'manual',
  });
  assert.equal(session.status, 303);
  const headers = { cookie: session.headers.get('set-cookie').split(';')[0] };
  const get = (path) => fetch(origin + path, { headers });
  assert.match(await (await get('/')).text(), /href="\/reports"/);
  const overview = await get('/reports');
  assert.equal(overview.status, 200);
  assert.equal(overview.headers.get('cache-control'), 'no-store');
  assert.match(await overview.text(), new RegExp(`href="/reports/${dates[0]}"`));
  assert.equal((await get('/reports/2025-09-28')).status, 404);
  assert.equal((await get('/reports?account=other')).status, 404);
  const detail = await (await get(`/reports/${dates[0]}`)).text();
  assert.match(detail, /<html lang="ko">/);
  assert.match(detail, /<meta name="viewport"/);
  assert.match(detail, new RegExp(`<h1>${dates[0]}</h1>`));
  assert.doesNotMatch(detail, /private-synthetic-account/);
  const json = await (await get('/reports.json')).json();
  assert.equal(json.days[0].status, 'no_signal');
  assert.equal(json.strategyVersion, scope.strategyVersion);
  assert.equal(Object.hasOwn(json, 'accountId'), false);
  state.strategyVersion = 'unrelated-version';
  assert.equal((await get('/reports.json')).status, 403);
  state.strategyVersion = scope.strategyVersion;
  state.accountId = 'unapproved';
  assert.equal((await get('/reports.json')).status, 403);
  state.accountId = scope.accountId;
  state.mode = 'supervised';
  assert.equal((await get('/reports.json')).status, 403);
});

test('the standalone console opens an explicitly scoped private forward report', {
  timeout: 5000,
}, async (t) => {
  const { directory, plan, config, scope } = start(t, strategies[2], { dates: dates.slice(0, 1) });
  runTradingForwardDay(directory, plan, day(dates[0]));
  const path = join(directory, 'report-config.json');
  const passphrase = randomBytes(24).toString('hex');
  const command = ['scripts/trading-console.ts', '--forward', path];
  const other = start(t, strategies[0], { dates: dates.slice(0, 1) });
  runTradingForwardDay(other.directory, other.plan, day(dates[0]));
  const content = JSON.stringify({
    ...scope,
    ...config,
    retentionDays: 3000,
    alternatives: [{ directory: other.directory, strategyVersion: other.scope.strategyVersion }],
    comparisons: [comparison(scope, other.scope.strategyVersion)],
  });
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o644);
  const rejected = spawnSync(process.execPath, command, {
    input: `${passphrase}\n`,
    env: {},
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  chmodSync(path, 0o600);
  const child = spawn(process.execPath, command, { env: {} });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  child.stdin.end(`${passphrase}\n`);
  const lines = createInterface({ input: child.stdout });
  const { value: origin } = await lines[Symbol.asyncIterator]().next();
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const signedIn = await fetch(`${origin}/session`, {
    method: 'POST',
    headers: { origin },
    body: new URLSearchParams({ password: passphrase }),
    redirect: 'manual',
  });
  const cookie = signedIn.headers.get('set-cookie').split(';')[0];
  const response = await fetch(`${origin}/reports.json`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.days[0].status, 'no_signal');
  const [quarter] = report.quarters;
  assert.equal(quarter.usdPerformance.returnBps, 0);
  assert.equal(quarter.benchmark.sp500.returnBps, 250);
  assert.equal(quarter.benchmark.nasdaq100.returnBps, -500);
  assert.equal(quarter.benchmark.nasdaq100.maxDrawdownBps, 500);
  assert.equal(quarter.benchmark.cash.returnBps, 10);
  assert.deepEqual(quarter.switchCosts, [
    { strategyVersion: other.scope.strategyVersion, usdCents: '500', netDifferenceBps: -50 },
  ]);
  const html = await (await fetch(`${origin}/reports`, { headers: { cookie } })).text();
  assert.match(html, /S&amp;P 500.*2\.50%/);
  assert.match(html, /Nasdaq-100.*-5\.00%/);
  assert.match(html, /현금.*0\.10%/);
  assert.match(html, /교체 비용.*5 USD.*-0\.50%p/);
  assert.doesNotMatch(html, /private-synthetic-account/);
});

function buyDay(date) {
  const input = day(date);
  const bars = [];
  for (let i = 1; bars.length < 120; i++) {
    const time = new Date(Date.parse(date) - i * 86_400_000);
    if (time.getUTCDay() % 6 === 0) continue;
    const closeDate = time.toISOString().slice(0, 10);
    bars.unshift({
      date: closeDate,
      timestamp: `${closeDate}T20:00:00Z`,
      availableAt: input.observedAt,
      closePrice: bars.length ? '99' : '100',
      currency: 'USD',
      volume: '20000',
    });
  }
  const current = {
    currency: 'USD',
    session: 'regular',
    sourceTime: input.observedAt,
    availableAt: input.observedAt,
  };
  return {
    ...input,
    frame: {
      ...input.frame,
      listings: [
        {
          market: 'NYSE',
          symbol: 'A',
          isinCode: null,
          eligibility: { eligible: true, reason: 'SUFFICIENT_HISTORY' },
          bars,
          execution: {
            session: input.frame.session,
            price: { ...current, price: '100' },
            quote: { ...current, bid: '100', ask: '100' },
            conditions: {
              availableAt: input.observedAt,
              orderableUntil: `${date}T19:00:00Z`,
              buy: true,
              sell: true,
            },
          },
        },
      ],
    },
    fillBps: { 'NYSE:A': 5000 },
  };
}

test('repeat reads and a failed summary leave forward allocations and fills identical', (t) => {
  const control = start(t);
  const reported = start(t);
  for (const run of [control, reported])
    runTradingForwardDay(run.directory, run.plan, day(dates[0]));
  const asOf = '2025-09-29T23:00:00Z';
  assert.throws(() =>
    readTradingReport(
      { ...reported.config, directory: join(reported.directory, 'missing') },
      reported.scope,
      asOf,
    ),
  );
  const trade = buyDay(dates[1]);
  const expected = runTradingForwardDay(control.directory, control.plan, trade);
  const actual = runTradingForwardDay(reported.directory, reported.plan, trade);
  assert.equal(actual.status, 'traded');
  assert.deepEqual(actual.orders, expected.orders);
  const opts = {
    ...reported.config,
    ai: [{ ...reported.scope, date: dates[1], observedAt: asOf, status: 'failed' }],
  };
  const [first, second] = [0, 1].map(() => readTradingReport(opts, reported.scope, asOf));
  assert.deepEqual(first, second);
  assert.equal(first.days[1].ai, 'failed');
  assert.equal(first.days[1].evidence.decisions[0].signal, 'entry');
  assert.deepEqual(first.days[1].evidence.orders[0], {
    listingId: 'NYSE:A',
    side: 'buy',
    status: 'partial',
    referencePriceUsd: '100',
    plannedUsdCents: '16000',
    amountUsdCents: '8000',
    feeUsdCents: '4',
    quantityMicros: '799200',
  });
  assert.deepEqual(
    readTradingForward(reported.directory).days,
    readTradingForward(control.directory).days,
  );
});

test('a later account reconciliation cannot backfill the earlier performance mark', (t) => {
  const { directory, plan, config, scope } = start(t);
  runTradingForwardDay(directory, plan, day(dates[0]));
  runTradingForwardDay(directory, plan, day(dates[1], { valuation: null }));
  runTradingForwardDay(
    directory,
    plan,
    day(dates[1], { frame: null, observedAt: '2025-09-30T12:00:00Z' }),
  );
  const before = readTradingReport(config, scope, '2025-09-29T23:00:00Z');
  assert.equal(before.days[1].status, 'account_missing');
  assert.equal(before.days[1].evidence, null);
  runTradingForwardDay(directory, plan, day(dates[2]));
  const after = readTradingReport(config, scope, '2025-09-30T23:00:00Z');
  assert.equal(after.days[1].status, 'reconciled');
  assert.deepEqual(after.months[0].performance, {
    status: 'unknown',
    reason: 'valuations_incomplete',
  });
});

test('a quarter records an unknown result when the other run used different valuation cutoffs', (t) => {
  const primary = start(t);
  const alternate = start(t, strategies[0]);
  for (const date of dates) {
    runTradingForwardDay(primary.directory, primary.plan, day(date));
    const input = day(date);
    input.observedAt = `${date}T13:46:00Z`;
    input.frame.asOf = input.observedAt;
    runTradingForwardDay(alternate.directory, alternate.plan, input);
  }
  const result = readTradingReport(
    {
      ...primary.config,
      alternatives: [
        { directory: alternate.directory, strategyVersion: alternate.scope.strategyVersion },
      ],
    },
    primary.scope,
    '2025-10-01T23:00:00Z',
  );
  assert.deepEqual(result.quarters[0].alternatives[0], {
    strategyVersion: alternate.scope.strategyVersion,
    status: 'unknown',
    reason: 'scope_incomparable',
  });
});

test('quarterly USD performance includes the final execution fee and slippage but excludes deposits and FX', (t) => {
  const { directory, plan, scope, config } = start(t);
  const first = day(dates[0]);
  first.valuation.cashTransferUsdCents = '10000';
  runTradingForwardDay(directory, plan, first);
  const trade = buyDay(dates[1]);
  trade.valuation.krwPerUsdHundredths = '110000';
  runTradingForwardDay(directory, plan, trade);
  const result = readTradingReport(config, scope, '2025-09-29T23:00:00Z');
  assert.deepEqual(result.quarters[0].usdPerformance, {
    status: 'measured',
    openingDate: null,
    valuationThrough: dates[1],
    pnlUsdCents: '-14',
    returnBps: -1,
    maxDrawdownBps: 1,
  });
  assert.equal(
    readTradingReport(config, scope, '2025-09-30T23:00:00Z').quarters[0].usdPerformance,
    'unknown',
  );
});

function comparison(scope, version) {
  return {
    ...scope,
    source: 'synthetic',
    period: '2025-Q3',
    currency: 'USD',
    basis: 'net_total_return',
    openingAt: null,
    times: [day(dates[0]).observedAt],
    observedAt: '2025-09-26T14:00:00Z',
    sp500: { listingId: 'NYSE:SP', values: ['10000', '10250'] },
    nasdaq100: { listingId: 'NASDAQ:NQ', values: ['10000', '9500'] },
    cash: { values: ['10000', '10010'] },
    switchCosts: [{ strategyVersion: version, usdCents: '500' }],
  };
}

test('quarter comparisons reject incomplete or ambiguous evidence, mismatched cutoffs and future costs', (t) => {
  const { directory, plan, config, scope } = start(t);
  const other = start(t, strategies[0]);
  runTradingForwardDay(directory, plan, day(dates[0]));
  runTradingForwardDay(other.directory, other.plan, day(dates[0]));
  const { strategyVersion } = other.scope;
  const good = comparison(scope, strategyVersion);
  const asOf = '2025-09-26T15:00:00Z';
  const alternatives = [{ directory: other.directory, strategyVersion }];
  const read = (...comparisons) =>
    readTradingReport({ ...config, alternatives, comparisons }, scope, asOf).quarters[0];
  const current = read({ ...good, observedAt: asOf });
  const cost = { strategyVersion, usdCents: '500', netDifferenceBps: -50 };
  assert.equal(current.alternatives[0].status, 'compared');
  assert.deepEqual(current.switchCosts, [cost]);
  assert.deepEqual(current.alternatives[0].switchCost, cost);
  for (const change of [
    { observedAt: '2025-09-26T15:00:00.001Z' },
    { observedAt: '2025-09-26T16:00:00Z' },
    { currency: 'KRW' },
    { basis: 'gross' },
    { times: [day(dates[1]).observedAt] },
    { accountId: 'other' },
    { strategyVersion: 'other' },
    { openingAt: good.observedAt },
  ]) {
    const quarter = read({ ...good, ...change });
    assert.equal(quarter.switchCosts, 'unknown');
    assert.equal(quarter.alternatives[0].status, 'compared');
    assert.equal(quarter.alternatives[0].switchCost, null);
    assert.equal(quarter.benchmark, 'unknown');
  }
  assert.equal(read(good, good).benchmark, 'unknown');
  const comparisons = [{ ...good, nasdaq100: { ...good.nasdaq100, values: ['10000'] } }];
  const partial = readTradingReport({ ...config, comparisons }, scope, asOf).quarters[0];
  assert.equal(partial.benchmark.nasdaq100, 'unknown');
  assert.equal(partial.benchmark.sp500.returnBps, 250);
  assert.equal(partial.switchCosts, 'unknown');
});

test('a fixed source window caps report access and expires only old details on the next day', (t) => {
  const { directory, plan, config, scope } = start(t, strategies[2], { reportRetentionDays: 1 });
  runTradingForwardDay(directory, plan, day(dates[0]));
  const read = (at) => readTradingReport(config, scope, at).days.map((d) => d.date);
  assert.deepEqual(read('2025-09-27T13:45:00Z'), [dates[0]]);
  assert.deepEqual(read('2025-09-27T13:45:00.000001Z'), []);
  assert.equal(readTradingForward(directory).days[0].status, 'no_signal');
  runTradingForwardDay(directory, plan, buyDay(dates[1]));
  const saved = readTradingForward(directory);
  assert.equal(saved.days[0].status, 'expired');
  assert.equal(saved.days[1].status, 'traded');
  assert.equal(saved.journal.entries.length, 2);
  assert.deepEqual(read('2025-09-26T14:00:00Z'), []);
});

test('expiry is scoped, repeatable and carries only the balances needed for the next session', (t) => {
  const run = start(t, strategies[2], { reportRetentionDays: 1 });
  const control = start(t);
  const { directory, plan } = run;
  for (const item of [run, control]) {
    runTradingForwardDay(item.directory, item.plan, day(dates[0]));
    runTradingForwardDay(item.directory, item.plan, buyDay(dates[1]));
  }
  const expire = (at, expected = plan) => expireTradingForwardReports(directory, expected, at);
  const before = readTradingForward(directory);
  const at = '2025-09-30T13:45:00.001Z';
  assert.throws(() => expire(at, { ...plan, accountId: 'other' }), /scope/);
  assert.throws(() => expire(at, { ...plan, reportRetentionDays: 2 }), /scope/);
  assert.throws(() => expire('bad'), /policy/);
  assert.throws(() => expireTradingForwardReports(control.directory, control.plan, at), /policy/);
  assert.deepEqual(readTradingForward(directory), before);
  assert.equal(expire('2025-09-30T13:45:00Z'), 0);
  assert.equal(expire(at), 1);
  assert.equal(expire(at), 0);
  const saved = readTradingForward(directory);
  assert.deepEqual(saved.journal, before.journal);
  assert.deepEqual(saved.observedDates, before.observedDates);
  for (const key of [
    'orders',
    'positions',
    'cashUsdCents',
    'decisions',
    'excluded',
    'reasons',
    'usd',
  ])
    assert.ok(!Object.hasOwn(saved.days[1], key));
  const next = buyDay(dates[2]);
  next.observedAt = next.frame.asOf = '2025-09-30T13:45:01Z';
  next.valuation.marksUsd = { 'NYSE:A': '100' };
  assert.deepEqual(
    runTradingForwardDay(directory, plan, next),
    runTradingForwardDay(control.directory, control.plan, next),
  );
  assert.equal(readTradingForward(directory).carry, undefined);
});

test('expired unresolved accounts remain blocked until reconciliation and never republish details', (t) => {
  const { directory, plan, scope, config } = start(t, strategies[2], { reportRetentionDays: 1 });
  const original = runTradingForwardDay(directory, plan, { ...buyDay(dates[0]), valuation: null });
  assert.ok(original.decisions.length > 0);
  assert.equal(expireTradingForwardReports(directory, plan, '2025-09-28T10:00:00Z'), 1);
  const expired = readTradingForward(directory).days[0];
  assert.equal(readTradingForward(directory).journal.pendingDate, dates[0]);
  assert.throws(() => runTradingForwardDay(directory, plan, day(dates[1])), /Unexpected/);
  assert.throws(
    () => runTradingForwardDay(directory, plan, day(dates[0], { frame: null })),
    /chronology/,
  );
  runTradingForwardDay(
    directory,
    plan,
    day(dates[0], { frame: null, observedAt: '2025-09-28T10:00:00Z' }),
  );
  const saved = readTradingForward(directory);
  assert.equal(saved.journal.pendingDate, null);
  assert.equal(saved.days[0].status, 'expired');
  assert.equal(saved.days[0].decisionsDigest, expired.decisionsDigest);
  assert.equal(saved.days[0].digest, expired.digest);
  assert.equal(saved.days[0].reconciledAt, '2025-09-28T10:00:00Z');
  assert.deepEqual(readTradingReport(config, scope, '2025-09-26T15:00:00Z').days, []);
});

test('expiry never clears a loss stop or releases the same day for replay', (t) => {
  for (const value of [0, -1, 1.1, '1', null])
    assert.throws(() => start(t, strategies[2], { reportRetentionDays: value }), /scope/);
  const { directory, plan } = start(t, strategies[2], { reportRetentionDays: 1 });
  const loss = day(dates[0]);
  loss.valuation.krwPerUsdHundredths = '70000';
  assert.equal(runTradingForwardDay(directory, plan, loss).risk.stage, 30);
  assert.equal(expireTradingForwardReports(directory, plan, '2025-09-28T10:00:00Z'), 1);
  assert.throws(() => runTradingForwardDay(directory, plan, loss), /Unexpected/);
  const rebound = runTradingForwardDay(directory, plan, buyDay(dates[1]));
  assert.equal(rebound.risk.stage, 30);
  assert.deepEqual(rebound.orders, []);
});

test('an empty expiry run prevents backdating even after an earlier cleanup request', (t) => {
  const { directory, plan } = start(t, strategies[2], { reportRetentionDays: 1 });
  assert.equal(expireTradingForwardReports(directory, plan, '2025-09-28T10:00:00Z'), 0);
  assert.equal(expireTradingForwardReports(directory, plan, '2025-09-25T10:00:00Z'), 0);
  assert.throws(() => runTradingForwardDay(directory, plan, day(dates[0])), /chronology/);
  assert.deepEqual(readTradingForward(directory).days, []);
});
