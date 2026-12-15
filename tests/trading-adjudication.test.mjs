import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import * as review from '../scripts/trading-adjudication.ts';
import { syntheticBacktestInput } from '../scripts/trading-backtest-example.ts';
import { startTradingConsole } from '../scripts/trading-console.ts';
import {
  createTradingForward,
  expireTradingForwardReports,
  runTradingForwardDay,
} from '../scripts/trading-forward.ts';
import { freezeTradingStrategies } from '../scripts/trading-strategy.ts';

const names = ['base', 'slippage', 'buyMiss', 'buyHalf', 'sellMiss', 'sellHalf'];
function comparisons(excessCagrPoints, drawdownReductionPoints) {
  return Object.fromEntries(
    names.map((key) => [
      key,
      {
        againstBenchmark: { excessCagrPoints, drawdownReductionPoints },
      },
    ]),
  );
}

test('return improvement requires two points at base and strictly positive excess on every stress', () => {
  const paths = comparisons(2, 0);
  const assess = () => review.assessTradingScenarios('return_improvement', paths, false);
  assert.deepEqual(assess(), []);
  for (const key of names) {
    paths[key].againstBenchmark.excessCagrPoints = key === 'base' ? 1.9999 : 0;
    assert.deepEqual(assess(), [key]);
    paths[key].againstBenchmark.excessCagrPoints = key === 'base' ? 2 : 0.0001;
  }
  assert.deepEqual(assess(), []);
});

test('risk reduction allows one point of underperformance, requires five points of relief at base and relief against both references on every stress', () => {
  const paths = comparisons(-1, 5);
  for (const path of Object.values(paths)) path.againstIncumbent = { ...path.againstBenchmark };
  const assess = () => review.assessTradingScenarios('risk_reduction', paths, true);
  assert.deepEqual(assess(), []);
  for (const key of names) {
    for (const reference of [paths[key].againstBenchmark, paths[key].againstIncumbent]) {
      reference.excessCagrPoints = -1.0001;
      assert.deepEqual(assess(), [key]);
      reference.excessCagrPoints = -1;
      reference.drawdownReductionPoints = key === 'base' ? 4.9999 : 0;
      assert.deepEqual(assess(), [key]);
      reference.drawdownReductionPoints = key === 'base' ? 5 : 0.0001;
    }
  }
  assert.deepEqual(assess(), []);
});

const example = syntheticBacktestInput();
const account = 'simulation';
const end = '2025-12-31';
function directory(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'adjudication-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function book(t) {
  const dir = directory(t);
  review.createTradingAdjudication(dir, account);
  return dir;
}

function candidate(
  t,
  dir,
  { dates, forwardStart = 0, decisions = [end], settings = {}, replacement, reportRetentionDays },
) {
  const strategy = freezeTradingStrategies({
    from: dates[0],
    through: decisions.at(-1),
    decisionDates: decisions,
    evaluation: 'return_improvement',
    research: [],
    ...settings,
  })[2];
  const forward = directory(t);
  const plan = {
    source: 'synthetic',
    accountId: account,
    strategy,
    initialKrw: '1300000',
    cashUsdCents: '100000',
    dates: dates.slice(forwardStart),
    ...(reportRetentionDays === undefined ? {} : { reportRetentionDays }),
  };
  createTradingForward(forward, plan);
  const registration = {
    dates,
    initialUsdCents: 100000n,
    costs: example.costs,
    benchmark: {
      ...example.benchmark,
      availableAt: '2024-01-01T13:00:00Z',
      validFrom: '2024-01-01',
      validThrough: '2027-01-01',
    },
    replacement,
  };
  review.registerTradingCandidate(dir, account, forward, registration);
  const judge = (date, days) =>
    review.adjudicateTradingStrategy(dir, account, strategy.version, date, days);
  function observe({ frame, krwPerUsdHundredths }, fill = 10000) {
    return runTradingForwardDay(forward, plan, {
      frame,
      date: frame.date,
      observedAt: frame.asOf,
      paused: false,
      fillBps: { 'NYSE:A:US0123456789': fill },
      valuation: {
        krwPerUsdHundredths: String(krwPerUsdHundredths),
        cashTransferUsdCents: '0',
        marksUsd: {
          'NYSE:A:US0123456789': frame.listings.find((row) => row.symbol === 'A').execution.price
            .price,
        },
      },
    });
  }
  return { strategy, forward, registration, judge, observe, plan };
}

test('confirmed forward loss rejects immediately even with missing replay and cannot be retried', (t) => {
  const dir = book(t);
  const dates = example.days.map((day) => day.frame.date);
  const run = candidate(t, dir, { dates });
  run.observe({ ...example.days[0], krwPerUsdHundredths: 104000n });
  const result = run.judge(dates[0], []);
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason, 'forward_loss');
  assert.equal(result.nextDecision, null);
  assert.deepEqual(run.judge(end, example.days), result);
  assert.deepEqual(review.readTradingAdjudication(dir, account).results, [result]);
  assert.throws(() => review.readTradingAdjudication(dir, 'other'));
  assert.throws(() => review.registerTradingCandidate(dir, account, run.forward, run.registration));
});

function schedule(first, last, trades) {
  const n = trades * 2;
  const start = Date.parse(first);
  return Array.from({ length: n }, (_, i) =>
    new Date(start + Math.floor((i * (Date.parse(last) - start)) / (n - 1) / 86400000) * 86400000)
      .toISOString()
      .slice(0, 10),
  );
}
const year = [...schedule('2025-01-01', '2025-06-30', 20), ...schedule('2025-07-01', end, 10)];

function replay(dates, profitable = true) {
  const history = Array.from({ length: 120 }, (_, i) =>
    new Date(Date.parse(dates[0]) - (120 - i) * 86400000).toISOString().slice(0, 10),
  );
  return dates.map((date, i) => {
    const day = structuredClone(example.days[0]);
    const asOf = `${date}T13:45:00Z`;
    const session = {
      startTime: `${date}T13:30:00Z`,
      endTime: `${date}T20:00:00Z`,
      availableAt: asOf,
    };
    Object.assign(day.frame, { date, asOf, session });
    day.availableAt = asOf;
    for (const row of day.frame.listings) {
      const stock = row.symbol === 'A';
      const close = stock ? (i % 2 ? '99' : '101') : '20';
      const price = stock && profitable ? (i % 2 ? '101' : '99') : close;
      row.bars.forEach((bar, j) => {
        const label = history[j];
        Object.assign(bar, {
          date: label,
          timestamp: `${label}T12:00:00Z`,
          availableAt: asOf,
          closePrice: j === 119 ? close : stock ? '100' : '20',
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
    return day;
  });
}

function prepare(t, dir, options = {}) {
  const { dates = year, forwardStart = 40, profitable = true, fill = 10000, history = 0 } = options;
  const run = candidate(t, dir, { dates, forwardStart, ...options });
  const days = replay(dates, profitable);
  for (let i = 0; i < history; i++)
    days[i * 2].frame.listings.find((row) => row.symbol === 'A').bars[67].closePrice = '102';
  for (const day of days.slice(forwardStart)) assert.equal(run.observe(day, fill).observed, true);
  return { ...run, days };
}

test('one year with six months forward counts the ten overlapping round trips once and never approves live orders', (t) => {
  const dir = book(t);
  const { judge, days } = prepare(t, dir);
  const result = judge(end, days);
  assert.equal(result.status, 'passed');
  assert.equal(result.asOf, end);
  assert.equal(result.nextDecision, null);
  assert.equal(result.trades, 30);
  assert.equal(result.forwardTrades, 10);
  assert.equal(result.forwardFrom, '2025-07-01');
  assert.equal(result.liveEligible, false);
  assert.deepEqual(Object.keys(result.paths), names);
  assert.equal(review.readTradingAdjudication(dir, account).adopted, null);
});

test('base sample needs 30 trades, ten with both ends observed, and inclusive twelve and six calendar months', (t) => {
  for (const [dates, forwardStart, reason, total, count] of [
    [year.filter((_, i) => i !== 4 && i !== 5), 38, 'sample', 29, 10],
    [
      [...schedule('2025-01-01', '2025-06-30', 21), ...schedule('2025-07-01', end, 9)],
      42,
      'sample',
      30,
      9,
    ],
    [['2025-01-02', ...year.slice(1)], 40, 'period', 30, 10],
    [[...year.slice(0, 40), '2025-07-02', ...year.slice(41)], 40, 'period', 30, 10],
    [year, 0, 'qualified', 30, 30],
    [['2025-01-02', ...year.slice(1)], 0, 'period', 30, 30],
    [year, 41, 'period', 30, 9],
  ]) {
    const { judge, days } = prepare(t, book(t), { dates, forwardStart });
    const result = judge(end, days);
    assert.equal(result.reason, reason);
    assert.equal(result.status, reason === 'qualified' ? 'passed' : 'held');
    assert.equal(result.trades, total);
    assert.equal(result.forwardTrades, count);
  }
});

test('quarterly extensions stop at the first sufficient cumulative sample even on delayed review', (t) => {
  const march = '2026-03-31';
  const june = '2026-06-30';
  const dates = [...year.slice(0, 38), ...year.slice(40), '2026-01-05', march, '2026-04-01', june];
  const options = { dates, forwardStart: 38, decisions: [end, march, june] };
  const { judge, days } = prepare(t, book(t), options);
  assert.equal(judge('2025-12-30', days.slice(0, 57)).nextDecision, end);
  const held = judge(end, days.slice(0, 58));
  assert.equal(held.reason, 'sample');
  assert.equal(held.trades, 29);
  assert.equal(held.nextDecision, march);
  assert.equal(judge('2026-01-05', days.slice(0, 59)).nextDecision, march);
  const amended = structuredClone(days);
  amended[0].krwPerUsdHundredths = 120000n;
  assert.throws(() => judge(june, amended), /changed/);
  const passed = judge(june, days);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.asOf, march);
  assert.equal(passed.trades, 30);
  assert.equal(passed.forwardTrades, 11);
  assert.equal(passed.from, dates[0]);
  const late = prepare(t, book(t), { ...options, profitable: false });
  const failed = late.judge(june, late.days);
  assert.equal(failed.asOf, march);
  assert.equal(failed.status, 'rejected');
  assert.equal(failed.reason, 'performance');
  assert.deepEqual(late.judge(june, days), failed);
});

test('uncertain replay, missing or mismatched observations and reused evidence cannot decide a version', (t) => {
  const { judge, days } = prepare(t, book(t));
  const changed = structuredClone(days);
  changed[41].frame.listings.find((row) => row.symbol === 'A').execution.price.price = '100';
  const exploration = structuredClone(days);
  exploration[1].frame.coverage = 'exploration';
  const missing = structuredClone(days);
  missing[4].actions = null;
  const stale = structuredClone(days);
  stale[45].frame.asOf = '2025-08-18T13:46:00Z';
  for (const input of [
    days.slice(1),
    [...days, days.at(-1)],
    changed,
    exploration,
    missing,
    stale,
  ]) {
    const result = judge(end, input);
    assert.equal(result.status, 'held');
    assert.equal(result.reason, 'evidence');
    assert.equal(result.nextDecision, end);
  }
  assert.equal(judge(end, days).status, 'passed');
  const partial = candidate(t, book(t), { dates: year, forwardStart: 40 });
  partial.observe(days[40]);
  assert.equal(partial.judge(end, days).reason, 'evidence');
  const noHistory = prepare(t, book(t), { forwardStart: 0, fill: 0 });
  assert.equal(noHistory.judge(end, noHistory.days).reason, 'sample');
});

test('any confirmed replay risk breach rejects before a decision date even without sufficient trades', (t) => {
  const dates = example.days.map((d) => d.frame.date);
  const run = candidate(t, book(t), { dates });
  const days = structuredClone(example.days.slice(0, 2));
  days[1].krwPerUsdHundredths = 100000n;
  const result = run.judge(dates[1], days);
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason, 'scenario_loss');
  assert.ok(result.lossPaths.includes('slippage'));
  assert.equal(result.nextDecision, null);
});

async function consoleFor(t, dir) {
  const passphrase = randomBytes(24).toString('hex');
  const state = {
    mode: 'paper',
    accountId: account,
    accountLabel: '연습',
    strategyVersion: '',
    approvedStrategyVersion: null,
    supervision: 'not_required',
    restrictions: [],
  };
  const server = await startTradingConsole({
    passphrase,
    approvedAccountId: account,
    readStatus: () => state,
    adjudicationDirectory: dir,
  });
  t.after(() => server[Symbol.asyncDispose]());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${origin}/session`, {
    method: 'POST',
    headers: { origin },
    redirect: 'manual',
    body: new URLSearchParams({ password: passphrase }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const get = () => fetch(`${origin}/adjudication`, { headers: { cookie } });
  const post = (action, version, revision, headers = {}, reason = '') =>
    fetch(`${origin}/adjudication`, {
      method: 'POST',
      redirect: 'manual',
      headers: { origin, cookie, ...headers },
      body: new URLSearchParams({ action, version, revision, reason }),
    });
  const read = () => review.readTradingAdjudication(dir, account);
  return { read, get, post, state, origin, cookie };
}

test('only the authenticated user on the approved paper account can adopt and permanently discard a reviewed version', async (t) => {
  const dir = book(t);
  const {
    judge,
    days,
    strategy: { version },
  } = prepare(t, dir);
  const { read, get, post, state, origin, cookie } = await consoleFor(t, dir);
  const pending = read().revision;
  assert.equal((await post('adopt', version, pending)).status, 409);
  assert.match(await (await get()).text(), /2025-12-31/);
  judge(end, days);
  const { revision } = read();
  const html = await (await get()).text();
  assert.ok(
    html.includes(revision) &&
      html.includes(version) &&
      html.includes('합격') &&
      html.includes('채택'),
  );
  assert.doesNotMatch(html, /synthetic-forward|simulation/);
  assert.equal((await post('adopt', version, pending)).status, 409);
  assert.equal((await post('adopt', version, revision, { cookie: '' })).status, 401);
  assert.equal(
    (await post('adopt', version, revision, { origin: 'https://invalid.test' })).status,
    403,
  );
  state.accountId = 'another';
  assert.equal((await post('adopt', version, revision)).status, 403);
  state.accountId = account;
  state.mode = 'supervised';
  assert.equal((await post('adopt', version, revision)).status, 403);
  state.mode = 'paper';
  assert.equal((await post('activate', version, revision)).status, 409);
  assert.equal(read().adopted, null);
  const responses = await Promise.all([
    post('adopt', version, revision),
    post('adopt', version, revision),
  ]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [303, 409]);
  assert.equal(read().adopted, version);
  const status = await (await fetch(`${origin}/status`, { headers: { cookie } })).json();
  assert.equal(status.liveOrders, false);
  assert.equal(read().liveEligible, false);
  assert.equal((await post('discard', version, revision)).status, 409);
  const after = read().revision;
  assert.equal((await post('discard', version, after)).status, 409);
  assert.equal((await post('discard', version, after, {}, '가설 변경 <x>')).status, 303);
  assert.equal(read().adopted, null);
  assert.equal((await post('adopt', version, read().revision)).status, 409);
  assert.deepEqual(
    read().history.map((h) => h.action),
    ['adopt', 'discard'],
  );
  assert.equal(read().history[1].reason, '가설 변경 <x>');
  assert.doesNotMatch(await (await get()).text(), /<x>/);
});

test('replacement requires a current incumbent, matching evaluation and period and clear net improvement after one switching charge', async (t) => {
  const dir = book(t);
  const options = {
    dates: [...schedule('2025-01-01', '2025-06-30', 30), ...schedule('2025-07-01', end, 10)],
    forwardStart: 60,
    history: 10,
  };
  const incumbent = prepare(t, dir, options);
  const current = incumbent.strategy;
  assert.equal(incumbent.judge(end, incumbent.days).status, 'passed');
  const { read, post, get } = await consoleFor(t, dir);
  const replacement = { incumbent: current, costUsdCents: 100n };
  assert.throws(() =>
    candidate(t, dir, { ...options, settings: { breakoutDays: 40 }, replacement }),
  );
  assert.equal((await post('adopt', current.version, read().revision)).status, 303);
  for (const settings of [
    { evaluation: 'risk_reduction' },
    { through: '2026-03-31', decisionDates: [end, '2026-03-31'] },
  ]) {
    assert.throws(() => candidate(t, dir, { ...options, settings, replacement }));
  }
  const expensive = prepare(t, dir, {
    ...options,
    settings: { breakoutDays: 42 },
    replacement: { ...replacement, costUsdCents: 4000n },
  });
  const rejected = expensive.judge(end, expensive.days);
  assert.equal(rejected.status, 'rejected');
  assert.ok(rejected.paths.base.againstBenchmark.excessCagrPoints > 2);
  assert.ok(rejected.paths.base.againstIncumbent.excessCagrPoints < 2);
  assert.equal((await post('replace', rejected.version, read().revision)).status, 409);
  const challenger = prepare(t, dir, { ...options, settings: { breakoutDays: 40 }, replacement });
  const result = challenger.judge(end, challenger.days);
  assert.equal(result.status, 'passed');
  assert.equal(result.replacementCostUsdCents, '100');
  assert.equal(result.incumbentVersion, current.version);
  assert.equal(read().adopted, current.version);
  assert.match(await (await get()).text(), /교체/);
  assert.equal((await post('adopt', result.version, read().revision)).status, 409);
  assert.equal((await post('replace', result.version, read().revision)).status, 303);
  assert.equal(read().adopted, result.version);
  assert.equal(read().history[1].previous, current.version);
  assert.equal(read().liveEligible, false);
});

test('forward-only sample requires 30 matched trades even when the replay closes 30 and 29 were observed', (t) => {
  const run = candidate(t, book(t), { dates: year });
  const days = replay(year);
  for (const [i, day] of days.entries()) run.observe(day, i === 0 ? 0 : 10000);
  const result = run.judge(end, days);
  assert.equal(result.status, 'held');
  assert.equal(result.forwardTrades, 29);
  assert.equal(result.reason, 'sample');
});

test('the simulation date and stored replay cannot be rolled back before the first deadline', (t) => {
  const run = prepare(t, book(t));
  const first = run.days.slice(0, 56);
  run.judge(year[55], first);
  assert.throws(() => run.judge(year[54], first.slice(0, -1)), /changed/);
  const changed = structuredClone(run.days);
  changed[0].krwPerUsdHundredths = 110000n;
  assert.throws(() => run.judge(end, changed), /changed/);
  assert.throws(() => run.judge(year[56], run.days), /future/);
  assert.equal(run.judge(end, run.days).status, 'passed');
});

test('standalone console reopens the approved account review with the report route still available', {
  timeout: 6000,
}, async (t) => {
  const dir = book(t);
  const run = prepare(t, dir);
  run.judge(end, run.days);
  const { version } = run.strategy;
  const app = await consoleFor(t, dir);
  assert.equal((await app.post('adopt', version, app.read().revision)).status, 303);
  const config = join(dir, 'report.json');
  writeFileSync(
    config,
    JSON.stringify({
      accountId: account,
      strategyVersion: version,
      directory: run.forward,
      retentionDays: 3000,
    }),
    { mode: 0o600 },
  );
  const child = spawn(
    process.execPath,
    ['scripts/trading-console.ts', '--forward', config, '--adjudication', dir],
    { env: {} },
  );
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  const password = randomBytes(24).toString('hex');
  child.stdin.end(`${password}\n`);
  const { value: origin } = await createInterface({ input: child.stdout })
    [Symbol.asyncIterator]()
    .next();
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const login = await fetch(`${origin}/session`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin },
    body: new URLSearchParams({ password }),
  });
  assert.equal(login.headers.get('location'), '/adjudication');
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const request = (path) => fetch(origin + path, { headers: { cookie } });
  assert.match(await (await request('/adjudication')).text(), /채택 중/);
  assert.equal((await request('/reports')).status, 200);
  const status = await (await request('/status')).json();
  assert.equal(status.strategyApproved, true);
  assert.equal(status.liveOrders, false);
});

test('an adverse-only breach on an open purchase is final even with no exit and incomplete stresses', (t) => {
  const dates = year.slice(0, 2);
  const run = candidate(t, book(t), { dates });
  const days = replay(dates);
  const stock = days[1].frame.listings.find((row) => row.symbol === 'A');
  stock.bars.at(-1).closePrice = '100';
  stock.execution.price.price = '99';
  Object.assign(stock.execution.quote, { bid: '99', ask: '99' });
  days[1].krwPerUsdHundredths = 104045n;
  const result = run.judge(dates[1], days);
  assert.equal(result.reason, 'scenario_loss');
  assert.deepEqual(result.lossPaths, ['slippage']);
});

test('a stale decision cannot authorize an ambiguous form or survive a missing journal', async (t) => {
  const dir = book(t);
  const {
    judge,
    days,
    strategy: { version },
  } = prepare(t, dir);
  judge(end, days);
  const { origin, cookie, read, post } = await consoleFor(t, dir);
  const { revision } = read();
  const form = new URLSearchParams({ action: 'adopt', version, revision });
  form.append('action', 'discard');
  const response = await fetch(`${origin}/adjudication`, {
    headers: { origin, cookie },
    method: 'POST',
    redirect: 'manual',
    body: form,
  });
  assert.equal(response.status, 409);
  assert.equal(read().adopted, null);
  rmSync(join(dir, 'synthetic-adjudication.sqlite'));
  assert.equal((await post('adopt', version, revision)).status, 503);
  assert.throws(read);
});

test('a changed version or account cannot supply the registered forward observations', (t) => {
  const dir = book(t);
  const first = prepare(t, dir);
  const other = prepare(t, dir, { settings: { breakoutDays: 54 } });
  assert.throws(() =>
    review.adjudicateTradingStrategy(dir, 'other', first.strategy.version, end, first.days),
  );
  assert.throws(() => review.adjudicateTradingStrategy(dir, account, 'unknown', end, first.days));
  const file = 'synthetic-forward.sqlite';
  copyFileSync(join(other.forward, file), join(first.forward, file));
  assert.throws(() => first.judge(end, first.days), /plan changed/);
  assert.equal(review.readTradingAdjudication(dir, account).adopted, null);
});

test('an unfinished first review must not conceal a later confirmed replay loss', (t) => {
  const dates = [...year, '2026-01-05', '2026-03-31'];
  const run = candidate(t, book(t), { dates, forwardStart: 40, decisions: [end, '2026-03-31'] });
  const days = replay(dates);
  assert.equal(run.judge(end, days.slice(0, 60)).reason, 'evidence');
  days[60].krwPerUsdHundredths = 80000n;
  assert.equal(run.judge(dates[60], days.slice(0, 61)).reason, 'scenario_loss');
});

test('a new forward loss cannot bypass the reviewed evidence digest', (t) => {
  const dates = [...year.slice(0, 38), ...year.slice(40), '2026-01-05', '2026-03-31'];
  const run = candidate(t, book(t), { dates, forwardStart: 38, decisions: [end, '2026-03-31'] });
  const days = replay(dates);
  for (const day of days.slice(38, 58)) run.observe(day);
  const original = days.slice(0, 58);
  assert.equal(run.judge(end, original).reason, 'sample');
  run.observe({ ...days[58], krwPerUsdHundredths: 80000n });
  const changed = structuredClone(original);
  changed[0].krwPerUsdHundredths = 110000n;
  assert.throws(() => run.judge(dates[58], changed), /changed/);
  assert.equal(run.judge(dates[58], original).reason, 'forward_loss');
});

test('a delayed observation or reconciliation can reject only on its US confirmation day', (t) => {
  for (const reconcile of [true, false]) {
    const dates = ['2025-01-02', '2025-01-03'];
    const run = candidate(t, book(t), { dates });
    const input = {
      date: dates[0],
      observedAt: '2025-01-02T13:45:00Z',
      frame: null,
      paused: false,
      fillBps: {},
      valuation: null,
    };
    if (reconcile) runTradingForwardDay(run.forward, run.plan, input);
    runTradingForwardDay(run.forward, run.plan, {
      ...input,
      observedAt: '2025-01-04T01:00:00Z',
      valuation: { krwPerUsdHundredths: '100000', cashTransferUsdCents: '0', marksUsd: {} },
    });
    assert.equal(run.judge(dates[0], []).status, 'held');
    const result = run.judge(dates[1], []);
    assert.equal(result.reason, 'forward_loss');
    assert.equal(result.asOf, dates[1]);
  }
});

test('expiry preserves a reviewed quarter and the next decision counts expired round trips', (t) => {
  const march = '2026-03-31';
  const dates = [...year.slice(0, 38), ...year.slice(40), '2026-01-05', march];
  const run = candidate(t, book(t), {
    dates,
    forwardStart: 38,
    decisions: [end, march],
    reportRetentionDays: 365,
  });
  const days = replay(dates);
  for (const row of days.slice(38, 58)) run.observe(row);
  assert.equal(run.judge(end, days.slice(0, 58)).reason, 'sample');
  for (const row of days.slice(58)) run.observe(row);
  assert.equal(expireTradingForwardReports(run.forward, run.plan, '2027-04-01T13:45:00Z'), 22);
  const amended = structuredClone(days);
  amended[0].krwPerUsdHundredths = 120000n;
  assert.throws(() => run.judge(march, amended), /changed/);
  const result = run.judge(march, days);
  assert.equal(result.status, 'passed');
  assert.equal(result.forwardTrades, 11);
});

test('a four-market loss cannot reject the three-market version', (t) => {
  const dir = book(t);
  const dates = example.days.map((day) => day.frame.date);
  const four = candidate(t, dir, { dates, settings: { universe: 'us_common_120' } });
  const three = candidate(t, dir, { dates, settings: { universe: 'us_three_market_common_120' } });
  four.observe({ ...example.days[0], krwPerUsdHundredths: 104000n });
  const rejected = four.judge(dates[0], []);
  assert.equal(rejected.status, 'rejected');
  assert.notEqual(three.strategy.version, four.strategy.version);
  const scheduled = three.judge(dates[0], []);
  assert.equal(scheduled.status, 'held');
  assert.equal(scheduled.reason, 'scheduled');
  assert.deepEqual(review.readTradingAdjudication(dir, account).results, [rejected, scheduled]);
});
