import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTradingForward, runTradingForwardDay } from '../scripts/trading-forward.ts';
import { notifyTradingDaily } from '../scripts/trading-notification-workflow.ts';
import {
  initializeTradingOwner,
  readTradingOwner,
  recordTradingFailure,
  runTradingOwner,
} from '../scripts/trading-order-owner.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import {
  assessTradingTransition,
  runTradingOrderJob,
  runTradingReportJob,
} from '../scripts/trading-transition.ts';
import { executionFixture } from './trading-execution-fixture.mjs';
import { handoff, runtime } from './trading-runtime-fixture.mjs';

const date = '2025-09-30';
const next = '2025-10-01';
const daily = {
  path: '/notifications',
  body: { recipient: 'synthetic-inbox', text: '일일 요약이 준비되었습니다.' },
};

async function setup(t) {
  const requests = [];
  const inbox = { reply: (res) => res.writeHead(202).end() };
  const server = createServer(async (req, res) => {
    const body = await json(req);
    requests.push({ path: req.url, body });
    inbox.reply(res, req.url, body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  const port = server.address().port;
  function temporary() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trading-transition-')));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }
  const directory = temporary();
  const { plan, owner } = executionFixture(port);
  const { scope, strategy } = plan;
  initializeTradingOwner(directory, scope, simulateTradingRisk(scope, []).journal, {
    notifications: true,
  });
  const recipient = 'synthetic-inbox';
  const source = {
    directory,
    scope,
    now: owner.now,
    notificationChannel: {
      port,
      recipient,
      approval: { port, recipient, mode: 'synthetic', kinds: ['daily', 'immediate'] },
    },
    snapshot: () => owner.refresh().snapshot,
    cancel: () => assert.fail('unexpected cancellation'),
  };
  const report = { directory: temporary(), retentionDays: 3 };
  const forward = {
    source: 'synthetic',
    strategy,
    accountId: scope.accountId,
    initialKrw: '1000000',
    cashUsdCents: '100000',
    dates: [date, next],
  };
  createTradingForward(report.directory, forward);
  for (const day of forward.dates)
    runTradingForwardDay(report.directory, forward, {
      date: day,
      observedAt: `${day}T13:40:00Z`,
      frame: null,
      valuation: { krwPerUsdHundredths: '100000', cashTransferUsdCents: '0', marksUsd: {} },
      fillBps: {},
      paused: false,
    });
  return {
    source,
    plan,
    owner,
    report,
    requests,
    inbox,
    state: () => readTradingOwner(directory, scope),
  };
}

test('one daily event cannot be resent after service rejection or by a different recipient', async (t) => {
  const { source, report, requests, inbox, state } = await setup(t);
  inbox.reply = (res) => res.writeHead(403).end();
  assert.equal(await notifyTradingDaily(source, report, date), 'rejected');
  source.notificationChannel.recipient = source.notificationChannel.approval.recipient =
    'synthetic-other';
  assert.equal(await notifyTradingDaily(source, report, date), null);
  assert.deepEqual(requests, [daily]);
  assert.equal(state().notifications.daily[date].status, 'rejected');
  assert.deepEqual(state().control.failures, []);
});

function slot(day = date) {
  return {
    mode: 'synthetic',
    action: 'orders',
    trigger: 'scheduled',
    date: day,
    opensAt: `${day}T13:45:00Z`,
    closesAt: `${day}T13:55:00Z`,
  };
}

test('internal generation has no outward calls and neither entry point catches up or crosses the dispatch deadline', async (t) => {
  const { source, report, requests, state } = await setup(t);
  const run = (options = {}) =>
    runTradingReportJob(source, report, { ...slot(), action: 'daily', ...options });
  assert.equal(await run({ action: 'inspect' }), 'generated');
  for (const change of [
    { mode: 'live' },
    { trigger: 'backfill' },
    { action: 'orders' },
    { closesAt: undefined },
    { opensAt: `${date}T13:45:00.001Z` },
    { closesAt: `${date}T13:45:00Z` },
    { ...slot(next), action: 'daily' },
  ]) {
    assert.equal(await run(change), null);
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(state().notifications.daily, {});
  const initial = source.now;
  let tick = 0;
  source.now = () => (++tick === 1 ? initial() : slot().closesAt);
  assert.equal(await run({ trigger: 'manual' }), null);
  assert.deepEqual(state().notifications.daily, {});
  tick = 0;
  source.now = () => (++tick < 3 ? initial() : slot().closesAt);
  assert.equal(await run(), null);
  assert.equal(state().notifications.daily[date]?.status, 'unknown');
  source.now = () => `${next}T13:45:00Z`;
  assert.equal(await run(), null);
  assert.deepEqual(requests, []);
  assert.equal(await run({ ...slot(next), action: 'daily' }), 'accepted');
  assert.equal(state().notifications.daily[date]?.status, 'unknown');
  assert.equal(state().notifications.daily[next]?.status, 'accepted');
  assert.deepEqual(requests, [daily]);
});

function start(t, { source, report }, options = {}) {
  const worker = fileURLToPath(new URL('./trading-transition-worker.mjs', import.meta.url));
  const input = {
    directory: source.directory,
    notificationChannel: source.notificationChannel,
    report,
    slot: { ...slot(), action: 'daily' },
    ...options,
  };
  const child = spawn(process.execPath, [worker, JSON.stringify(input)], {
    env: {},
    timeout: 10000,
  });
  const done = once(child, 'close');
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (data) => {
    stdout += data;
  });
  child.stderr.on('data', (data) => {
    stderr += data;
  });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await done;
  });
  return {
    child,
    done,
    async result() {
      assert.deepEqual(await done, [0, null], stderr);
      return JSON.parse(stdout);
    },
  };
}

test('overlapping manual and scheduled processes claim one date before the receiver answers', async (t) => {
  const app = await setup(t);
  const arrival = Promise.withResolvers();
  app.inbox.reply = (res) => arrival.resolve(res);
  const first = start(t, app);
  const res = await Promise.race([
    arrival.promise,
    first.done.then(() => assert.fail('early exit')),
  ]);
  assert.equal(app.state().notifications.daily[date]?.status, 'unknown');
  const manual = { slot: { ...slot(), action: 'daily', trigger: 'manual' } };
  assert.equal(await start(t, app, manual).result(), null);
  res.writeHead(202).end();
  assert.equal(await first.result(), 'accepted');
  assert.equal(await start(t, app).result(), null);
  assert.deepEqual(app.requests, [daily]);
});

for (const before of [true, false])
  test(`daily sender killed ${before ? 'before dispatch' : 'after receiver read'} cannot retry`, async (t) => {
    const app = await setup(t);
    const arrival = Promise.withResolvers();
    app.inbox.reply = () => arrival.resolve();
    const first = start(t, app, { before });
    if (!before) {
      await Promise.race([arrival.promise, first.done.then(() => assert.fail('early exit'))]);
      assert.ok(first.child.kill('SIGKILL'));
    }
    assert.deepEqual(await first.done, [null, 'SIGKILL']);
    assert.equal(app.state().notifications.daily[date]?.status, 'unknown');
    assert.equal(
      await start(t, app, { slot: { ...slot(), action: 'daily', trigger: 'manual' } }).result(),
      null,
    );
    assert.deepEqual(app.requests, before ? [] : [daily]);
    assert.deepEqual(app.state().control.failures, []);
  });

function evidence({ source }) {
  const version = 'a'.repeat(40);
  const old = {
    scheduled: 'stopped',
    manual: 'stopped',
    direct: 'stopped',
    bootEnabled: false,
    lastDate: date,
    inFlight: 0,
    lastDelivery: 'accepted',
    checkedAt: `${date}T13:45:03Z`,
  };
  return {
    mode: 'synthetic',
    observedAt: `${date}T13:45:04Z`,
    runtime: runtime(source.scope, version, `${date}T13:45:04Z`),
    version,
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
    receipt: { date, recipient: 'synthetic-inbox', confirmedAt: `${date}T13:45:01Z` },
    approval: {
      action: 'approve_transition',
      ...handoff(date),
      accountId: source.scope.accountId,
      strategyVersion: source.scope.strategyVersion,
      recipient: 'synthetic-inbox',
      version,
      approvedAt: `${date}T13:45:02Z`,
    },
    investmentReport: { ...old },
    candidateAlert: { ...old },
  };
}

async function rehearsed(t) {
  const app = await setup(t);
  assert.equal(await notifyTradingDaily(app.source, app.report, date), 'accepted');
  app.owner.now = app.source.now = () => `${date}T13:45:05Z`;
  app.evidence = evidence(app);
  return app;
}

test('transition rehearsal requires protected generation, a matching accepted notice, separate receipt, approval and both shutdowns in sequence', async (t) => {
  const app = await setup(t);
  const good = evidence(app);
  const inspect = (facts, report = app.report) =>
    assessTradingTransition(app.source, report, facts);
  const blocked = (facts, reason) => assert.ok(inspect(facts).blockers.includes(reason), reason);
  app.source.now = () => `${date}T13:45:05Z`;
  blocked(good, 'delivery');
  app.source.now = app.owner.now;
  assert.equal(await notifyTradingDaily(app.source, app.report, date), 'accepted');
  app.source.now = () => `${date}T13:45:05Z`;
  assert.deepEqual(inspect(good), { mode: 'synthetic', liveAccepted: false, blockers: [] });
  for (const key of [
    'mode',
    'configuration',
    'schedule',
    'permissions',
    'stateIsolation',
    'authoritySeparation',
    'authenticationOwner',
    'rateOwner',
    'mac',
    'dot',
    'mcp',
    'protectedAccess',
    'receipt',
    'approval',
    'version',
    'observedAt',
  ]) {
    blocked({ ...good, [key]: undefined }, key);
  }
  blocked({ ...good, mode: 'live' }, 'mode');
  blocked({ ...good, version: 'b'.repeat(40) }, 'approval');
  blocked({ ...good, observedAt: `${date}T13:46:00Z` }, 'observedAt');
  blocked({ ...good, receipt: { ...good.receipt, recipient: 'synthetic-other' } }, 'receipt');
  blocked({ ...good, approval: { ...good.approval, accountId: 'synthetic-other' } }, 'approval');
  blocked({ ...good, approval: { ...good.approval, approvedAt: `${date}T13:45:00Z` } }, 'approval');
  for (const job of ['investmentReport', 'candidateAlert']) {
    for (const change of [
      { scheduled: 'running' },
      { manual: 'available' },
      { inFlight: 1 },
      { lastDelivery: 'unknown' },
      { checkedAt: `${date}T13:45:01Z` },
    ]) {
      blocked({ ...good, [job]: { ...good[job], ...change } }, job);
    }
  }
  assert.ok(
    inspect(good, { ...app.report, directory: app.source.directory }).blockers.includes('report'),
  );
  app.source.notificationChannel.port = app.source.notificationChannel.approval.port = 1;
  blocked(good, 'delivery');
  assert.deepEqual(app.requests, [daily]);
});

test('failed transition preserves prior holds and reconciliation and does not reopen on corrected configuration', async (t) => {
  const { source, plan, owner, report, evidence, requests, state } = await rehearsed(t);
  recordTradingFailure(source, 'supervision');
  const previous = state().control.history;
  const run = (facts) => runTradingOrderJob(source, report, slot(), facts, plan, owner);
  const failed = await run({ ...evidence, dot: 'unknown' });
  assert.deepEqual(failed, [{ status: 'held', reason: 'transition' }]);
  const saved = state();
  assert.deepEqual(saved.control.failures, ['supervision', 'transition']);
  assert.deepEqual(saved.control.history.slice(0, previous.length), previous);
  assert.equal(saved.asOf, source.now());
  assert.equal(saved.notifications.daily[date].status, 'accepted');
  assert.equal((await run(evidence))[0].status, 'held');
  assert.deepEqual(state().control.failures, saved.control.failures);
  assert.deepEqual(requests, [
    daily,
    {
      path: '/notifications',
      body: { recipient: 'synthetic-inbox', text: '긴급 확인이 필요합니다.' },
    },
  ]);
});

test('failed protected report verification prevents direct owner submissions after restart', async (t) => {
  const { source, plan, owner, report, evidence, requests, state } = await rehearsed(t);
  const missing = { ...report, directory: source.directory };
  await runTradingOrderJob(source, missing, slot(), evidence, plan, owner);
  const orders = await runTradingOwner(source.directory, plan, source.snapshot(), owner);
  assert.deepEqual(orders, [{ status: 'held', reason: 'transition' }]);
  assert.equal(state().attempts.length, 0);
  assert.deepEqual(
    requests.map((r) => r.path),
    ['/notifications', '/notifications'],
  );
});

function orders(t, app, options = {}) {
  return start(t, app, { order: true, slot: slot(), evidence: app.evidence, ...options });
}

test('manual order entry sees the busy scheduled owner and cannot claim a second session', async (t) => {
  const app = await rehearsed(t);
  const arrival = Promise.withResolvers();
  app.inbox.reply = (res, _path, body) => {
    if (body.side === 'SELL') arrival.resolve(res);
    else res.end(JSON.stringify({ result: { orderId: 'BUY' } }));
  };
  const first = orders(t, app);
  const res = await Promise.race([
    arrival.promise,
    first.result().then((result) => assert.fail(JSON.stringify(result))),
  ]);
  try {
    const second = orders(t, app, { slot: { ...slot(), trigger: 'manual' } });
    assert.deepEqual(await second.result(), [{ status: 'held', reason: 'owner_busy' }]);
  } finally {
    res.end(JSON.stringify({ result: { orderId: 'SELL' } }));
    assert.deepEqual(
      (await first.result()).map((r) => r.status),
      ['accepted', 'accepted'],
    );
  }
  assert.deepEqual(
    app.requests.slice(1).map((r) => r.body.side),
    ['SELL', 'BUY'],
  );
  assert.equal(app.state().sessions.length, 1);
});

for (const before of [true, false])
  test(`interrupted order ${before ? 'before send' : 'after send'} stays reserved across failed transition and restart`, async (t) => {
    const app = await rehearsed(t);
    app.inbox.reply = (res, path) => {
      if (path === '/api/v1/orders') {
        first.child.kill('SIGKILL');
        res.destroy();
      } else res.writeHead(202).end();
    };
    const first = orders(t, app, { before });
    assert.deepEqual(await first.done, [null, 'SIGKILL']);
    const prior = app.state().attempts;
    assert.equal(prior[0].receipt.status, 'acceptance_unknown');
    assert.equal(prior[0].order.quantity, '1.111111');
    assert.equal(
      (await orders(t, app, { slot: { ...slot(), trigger: 'manual' } }).result())[0].reason,
      'broker_confirmation_required',
    );
    assert.equal(
      (await orders(t, app, { evidence: { ...app.evidence, mcp: 'active' } }).result())[0].reason,
      'transition',
    );
    assert.equal((await orders(t, app).result())[0].reason, 'transition');
    assert.deepEqual(app.state().attempts, prior);
    assert.deepEqual(app.state().control.failures, ['transition']);
    assert.deepEqual(
      app.requests.filter((r) => r.path === '/api/v1/orders').map((r) => r.body.side),
      before ? [] : ['SELL'],
    );
    assert.deepEqual(
      app.requests.filter((r) => r.path === '/notifications').map((r) => r.body.text),
      [daily.body.text, '긴급 확인이 필요합니다.', '긴급 확인이 필요합니다.'],
    );
  });

test('a receipt dated before the delivery response cannot satisfy transition approval', async (t) => {
  const app = await setup(t);
  app.inbox.reply = (res) => {
    app.source.now = () => `${date}T13:45:05Z`;
    res.writeHead(202).end();
  };
  assert.equal(await notifyTradingDaily(app.source, app.report, date), 'accepted');
  assert.ok(
    assessTradingTransition(app.source, app.report, evidence(app)).blockers.includes('receipt'),
  );
});

test('invalid consent does not consume the daily attempt and late orders cannot use the report path', async (t) => {
  const app = await setup(t);
  const { source, report, plan, owner, requests, state } = app;
  const approval = source.notificationChannel.approval;
  delete source.notificationChannel.approval;
  assert.equal(
    await runTradingReportJob(source, report, { ...slot(), action: 'daily' }),
    'unapproved',
  );
  assert.deepEqual(state().notifications.daily, {});
  source.notificationChannel.approval = approval;
  source.now = () => slot().closesAt;
  for (const trigger of ['scheduled', 'manual']) {
    const result = await runTradingOrderJob(
      source,
      report,
      { ...slot(), trigger },
      evidence(app),
      plan,
      owner,
    );
    assert.equal(result[0].reason, 'outside_window');
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(state().sessions, []);
});

test('substituting a different protected report after receipt cannot authorize the session', async (t) => {
  const app = await rehearsed(t);
  const other = await setup(t);
  const assessment = assessTradingTransition(app.source, other.report, app.evidence);
  assert.ok(assessment.blockers.includes('report'));
  assert.deepEqual(app.requests, [daily]);
  assert.deepEqual(other.requests, []);
});

test('a missed order window still reconciles and monitors an outstanding transition stop without catch-up', async (t) => {
  const app = await rehearsed(t);
  const { source, plan, owner, report, evidence, requests, state } = app;
  recordTradingFailure(source, 'transition');
  owner.now = source.now = () => slot().closesAt;
  const result = await runTradingOrderJob(
    source,
    report,
    slot(),
    evidence,
    plan,
    owner,
    owner.refresh().risk.day,
  );
  assert.equal(result[0].reason, 'outside_window');
  assert.equal(state().asOf, source.now());
  assert.equal(state().journal.entries.at(-1).date, date);
  assert.deepEqual(state().sessions, []);
  assert.deepEqual(
    requests.map((r) => r.path),
    ['/notifications', '/notifications'],
  );
});

test('a missing transition record latches the order hold and a report trigger cannot submit', async (t) => {
  const { source, report, plan, evidence, owner, requests, state } = await rehearsed(t);
  const run = (job, facts) => runTradingOrderJob(source, report, job, facts, plan, owner);
  assert.equal((await run({ ...slot(), action: 'inspect' }, evidence))[0].status, 'held');
  assert.deepEqual(requests, [daily]);
  assert.equal((await run(slot(), undefined))[0].reason, 'transition');
  assert.deepEqual(state().control.failures, ['transition']);
  assert.deepEqual(state().attempts, []);
});

test('snapshot and refresh exceptions persist one immediate account alert and never dispatch', async (t) => {
  for (const initial of [true, false]) {
    const { source, plan, owner, report, evidence, requests, state } = await rehearsed(t);
    const unavailable = () => {
      throw new Error('synthetic snapshot unavailable');
    };
    if (initial) source.snapshot = unavailable;
    else {
      const refresh = owner.refresh;
      source.snapshot = () => refresh().snapshot;
      owner.refresh = unavailable;
    }
    const run = () => runTradingOrderJob(source, report, slot(), evidence, plan, owner);
    assert.equal((await run())[0].status, 'held');
    if (initial) assert.equal((await run())[0].status, 'held');
    assert.equal(state().mismatch, true);
    assert.deepEqual(state().notifications.immediate.reasons, ['account_fault']);
    assert.equal(state().notifications.immediate.status, 'accepted');
    assert.deepEqual(state().attempts, []);
    assert.deepEqual(requests, [
      daily,
      {
        path: '/notifications',
        body: { recipient: 'synthetic-inbox', text: '긴급 확인이 필요합니다.' },
      },
    ]);
  }
});

test('order jobs retain the entry risk evidence through snapshot and notification waits', async (t) => {
  const { source, plan, owner, report, evidence, state, requests } = await rehearsed(t);
  const {
    snapshot,
    risk: { day },
  } = owner.refresh();
  day.flows = [{ kind: 'cash', beforeKrwE4: 7000000000n, amountKrwE4: 100000000n }];
  const pending = Promise.withResolvers();
  source.snapshot = () => pending.promise;
  owner.refresh = () => ({ hold: 'refresh_failed' });
  const run = runTradingOrderJob(source, report, slot(), evidence, plan, owner, day);
  day.flows[0].beforeKrwE4 = 10000000000n;
  pending.resolve(snapshot);
  await run;
  assert.equal(simulateTradingRisk(source.scope, [], state().journal).stage, 30);
  assert.deepEqual(requests, [
    daily,
    {
      path: '/notifications',
      body: { recipient: 'synthetic-inbox', text: '긴급 확인이 필요합니다.' },
    },
  ]);
});

test('order jobs reject a replaced refresh callback before leaving the snapshot wait', async (t) => {
  const { source, plan, owner, report, evidence, state, requests } = await rehearsed(t);
  const snapshot = source.snapshot();
  const pending = Promise.withResolvers();
  source.snapshot = () => pending.promise;
  const run = runTradingOrderJob(source, report, slot(), evidence, plan, owner);
  let reads = 0;
  owner.refresh = () => {
    reads++;
    throw new Error('swapped refresh');
  };
  pending.resolve(snapshot);
  const result = await run;
  assert.equal(reads, 0);
  assert.equal(result[0].status, 'held');
  assert.deepEqual(state().sessions, []);
  assert.deepEqual(requests, [daily]);
});

test('summary flags alone cannot establish a shared OCI runtime', async (t) => {
  const app = await rehearsed(t);
  const facts = { ...app.evidence, runtime: undefined };
  assert.ok(assessTradingTransition(app.source, app.report, facts).blockers.includes('runtime'));
});

test('the scheduled and manual OCI routes must share one scoped client, release and attempt ledger', async (t) => {
  const { source, report, evidence } = await rehearsed(t);
  const check = (runtime) =>
    assessTradingTransition(source, report, { ...evidence, runtime }).blockers;
  const good = evidence.runtime;
  assert.deepEqual(check(good), []);
  for (const key of ['accountId', 'strategyVersion', 'observedAt'])
    assert.ok(check({ ...good, [key]: 'other' }).includes('runtime'), key);
  for (const key of ['host', 'instance', 'client', 'tossState', 'attempts', 'node', 'version']) {
    const manual = { ...good.manual, [key]: 'other' };
    assert.ok(check({ ...good, manual }).includes('runtime'), key);
    const empty = { ...manual, [key]: '' };
    assert.ok(check({ ...good, manual: empty, scheduled: empty }).includes('runtime'), key);
  }
  for (const change of [
    { node: '0.0.0' },
    { version: 'b'.repeat(40) },
    { host: 'mac' },
    { attempts: good.manual.tossState },
  ]) {
    const route = { ...good.manual, ...change };
    assert.ok(check({ ...good, scheduled: route, manual: route }).includes('runtime'));
  }
});

test('handoff rejects missing final dates, overlapping or skipped slots and reboot replay', async (t) => {
  const { source, report, evidence } = await rehearsed(t);
  const check = (change) =>
    assessTradingTransition(source, report, { ...evidence, ...change }).blockers;
  const previous = { lastDate: '2025-09-29' };
  assert.deepEqual(
    check({
      approval: {
        ...evidence.approval,
        lastDates: { investmentReport: previous.lastDate, candidateAlert: previous.lastDate },
        nextDate: '2025-09-30',
      },
      runtime: {
        ...evidence.runtime,
        calendar: [
          { date: previous.lastDate, open: true },
          { date, open: true },
        ],
        timer: { ...evidence.runtime.timer, firstDate: '2025-09-30' },
      },
      candidateAlert: { ...evidence.candidateAlert, ...previous },
      investmentReport: { ...evidence.investmentReport, ...previous },
    }),
    [],
  );
  for (const job of ['candidateAlert', 'investmentReport']) {
    for (const change of [
      { lastDate: undefined },
      { lastDate: '2025-09-29' },
      { lastDate: '2025-10-01' },
      { bootEnabled: true },
      { direct: 'available' },
    ])
      assert.ok(check({ [job]: { ...evidence[job], ...change } }).includes(job));
  }
  for (const change of [
    { firstDate: '2025-09-30' },
    { firstDate: '2025-10-02' },
    { persistent: true },
    { active: false },
    { enabled: false },
    { timezone: undefined },
  ])
    assert.ok(
      check({
        runtime: { ...evidence.runtime, timer: { ...evidence.runtime.timer, ...change } },
      }).includes('schedule'),
    );
});

test('an already retired candidate timer needs its own approved final date and current shutdown checks', async (t) => {
  const { source, report, evidence } = await rehearsed(t);
  const lastDate = '2025-09-24';
  const facts = {
    ...evidence,
    approval: {
      ...evidence.approval,
      lastDates: { investmentReport: date, candidateAlert: lastDate },
    },
    candidateAlert: { ...evidence.candidateAlert, lastDate },
  };
  const inspect = () => assessTradingTransition(source, report, facts).blockers;
  assert.deepEqual(inspect(), []);
  facts.candidateAlert.manual = 'available';
  assert.ok(inspect().includes('candidateAlert'));
  facts.candidateAlert.manual = 'stopped';
  facts.candidateAlert.lastDelivery = 'unknown';
  assert.ok(inspect().includes('candidateAlert'));
});

test('matching approvals and timers cannot skip a session or rely on incomplete calendar evidence', async (t) => {
  const { source, report, evidence } = await rehearsed(t);
  const check = (lastDate, nextDate, calendar, zone = 'Asia/Seoul') => {
    const facts = structuredClone(evidence);
    facts.investmentReport.lastDate = facts.candidateAlert.lastDate = lastDate;
    facts.approval.lastDates = { candidateAlert: lastDate, investmentReport: lastDate };
    facts.approval.nextDate = facts.runtime.timer.firstDate = nextDate;
    facts.runtime.timer.timezone = zone;
    facts.runtime.calendar = calendar;
    return assessTradingTransition(source, report, facts).blockers;
  };
  const today = { date, open: true };
  const tomorrow = { date: '2025-10-01', open: true };
  const previous = { date: '2025-09-29', open: true };
  const expectHold = (...args) => assert.ok(check(...args).includes('schedule'));
  expectHold(previous.date, tomorrow.date, [previous, today, tomorrow]);
  expectHold(previous.date, tomorrow.date, [previous, tomorrow]);
  expectHold(date, date, [today]);
  expectHold(date, previous.date, [today, previous]);
  expectHold(date, tomorrow.date, [today, tomorrow], 'America/New_York');
  expectHold(date, tomorrow.date, undefined);
  expectHold(date, tomorrow.date, [today, { ...tomorrow, open: false }]);
  const friday = { date: '2025-09-26', open: true };
  const weekend = [
    { date: '2025-09-27', open: false },
    { date: '2025-09-28', open: false },
  ];
  expectHold(friday.date, previous.date, [friday, ...weekend, previous]);
  assert.deepEqual(
    check(friday.date, date, [friday, ...weekend, { ...previous, open: false }, today]),
    [],
  );
});
