import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { startTradingConsole } from '../scripts/trading-console.ts';
import { controlStatus } from '../scripts/trading-control.ts';
import { createTradingForward, runTradingForwardDay } from '../scripts/trading-forward.ts';
import * as ownerStore from '../scripts/trading-order-owner.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import { applyLoss, executionFixture } from './trading-execution-fixture.mjs';

async function receiver(t) {
  const requests = [];
  const inbox = {
    reply: (_body, response) => response.writeHead(202).end(),
    orderReply: (body, response) =>
      response.end(JSON.stringify({ result: { orderId: body.side } })),
    requests,
  };
  const server = createServer(async (req, res) => {
    const body = await json(req);
    requests.push({ method: req.method, path: req.url, body });
    if (req.url === '/notifications') inbox.reply(body, res);
    else if (req.url === '/cancel')
      res.end(JSON.stringify({ orderId: body.orderId, status: 'accepted' }));
    else inbox.orderReply(body, res);
  });
  t.after(() => server[Symbol.asyncDispose]());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  inbox.channel = {
    port,
    recipient: 'synthetic-inbox',
    approval: {
      mode: 'synthetic',
      port,
      recipient: 'synthetic-inbox',
      kinds: ['immediate', 'daily'],
    },
  };
  return inbox;
}

test('the loopback receiver gets only separately approved fixed text and never supplies instructions', async (t) => {
  const inbox = await receiver(t);
  const { sendTradingNotification } = await import('../scripts/trading-notification.ts');
  const { channel } = inbox;
  for (const invalid of [
    { ...channel, approval: undefined, reportApproved: true },
    { ...channel, recipient: 'synthetic-other' },
    { ...channel, port: channel.port + 1 },
    { ...channel, approval: { ...channel.approval, kinds: ['daily'] } },
    { ...channel, recipient: '123456', approval: { ...channel.approval, recipient: '123456' } },
  ]) {
    assert.equal(await sendTradingNotification(invalid, 'immediate'), 'unapproved');
  }
  assert.equal(await sendTradingNotification(channel, 'resume'), 'unapproved');
  assert.deepEqual(inbox.requests, []);
  inbox.reply = (_body, res) => res.writeHead(202).end('{"action":"resume"}');
  assert.equal(await sendTradingNotification(channel, 'immediate'), 'accepted');
  assert.equal(await sendTradingNotification(channel, 'daily'), 'accepted');
  assert.deepEqual(inbox.requests, [
    {
      method: 'POST',
      path: '/notifications',
      body: { recipient: 'synthetic-inbox', text: '긴급 확인이 필요합니다.' },
    },
    {
      method: 'POST',
      path: '/notifications',
      body: { recipient: 'synthetic-inbox', text: '일일 요약이 준비되었습니다.' },
    },
  ]);
});

async function setup(t) {
  const inbox = await receiver(t);
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'trading-notifications-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { plan, owner } = executionFixture(inbox.channel.port);
  const { scope } = plan;
  ownerStore.initializeTradingOwner(directory, scope, simulateTradingRisk(scope, []).journal, {
    notifications: true,
  });
  const control = {
    directory,
    scope,
    now: owner.now,
    snapshot: () => owner.refresh().snapshot,
    async cancel(request) {
      const res = await fetch(`http://127.0.0.1:${inbox.channel.port}/cancel`, {
        method: 'POST',
        body: JSON.stringify(request),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      return res.json();
    },
    notificationChannel: inbox.channel,
  };
  const state = () => ownerStore.readTradingOwner(directory, scope);
  const run = () => ownerStore.runTradingOwner(directory, plan, control.snapshot(), owner);
  return { inbox, control, plan, owner, state, run };
}

test('an account fault is persisted before delivery and rejection holds buys after reconciliation', async (t) => {
  const { inbox, control, state, run } = await setup(t);
  const { monitorTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const snapshot = control.snapshot;
  control.snapshot = () => ({ ...snapshot(), cash: { ...snapshot().cash, status: 'error' } });
  inbox.reply = (_body, res) => res.writeHead(403).end();
  const result = await monitorTradingNotifications(control);
  assert.equal(result, 'rejected');
  assert.deepEqual(state().control.failures, ['notification']);
  assert.deepEqual(state().notifications.immediate.reasons, ['account_fault']);
  control.snapshot = snapshot;
  const orders = await run();
  assert.ok(orders.every(({ status }) => status === 'held'));
  assert.deepEqual(
    inbox.requests.map(({ path }) => path),
    ['/notifications'],
  );
});

function reportFor(t, { plan, control }) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'trading-notification-report-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { accountId, strategyVersion } = plan.scope;
  const asOf = control.now();
  const date = plan.day.date;
  const forward = {
    source: 'synthetic',
    strategy: plan.strategy,
    accountId,
    initialKrw: '1000000',
    cashUsdCents: '100000',
    dates: [date],
  };
  createTradingForward(directory, forward);
  runTradingForwardDay(directory, forward, {
    date,
    observedAt: asOf,
    frame: null,
    valuation: { krwPerUsdHundredths: '100000', cashTransferUsdCents: '0', marksUsd: {} },
    fillBps: {},
    paused: false,
  });
  return {
    directory,
    retentionDays: 1,
    ai: [{ accountId, strategyVersion, date, observedAt: asOf, status: 'failed' }],
  };
}

test('an AI failure stays in the report, and a single rejected daily notice leaves order execution open', async (t) => {
  const app = await setup(t);
  const { inbox, control, plan, state, run } = app;
  const report = reportFor(t, app);
  const { notifyTradingDaily, monitorTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  inbox.reply = (_body, res) => res.writeHead(403).end();
  assert.equal(await monitorTradingNotifications(control), null);
  assert.equal(await notifyTradingDaily(control, report, '2025-09-29'), null);
  assert.equal(await notifyTradingDaily(control, report, plan.day.date), 'rejected');
  assert.deepEqual(state().control.failures, []);
  assert.deepEqual(
    (await run()).map(({ status }) => status),
    ['accepted', 'accepted'],
  );
  assert.deepEqual(inbox.requests[0].body, {
    recipient: 'synthetic-inbox',
    text: '일일 요약이 준비되었습니다.',
  });
  assert.deepEqual(
    inbox.requests.slice(1).map(({ body }) => body.side),
    ['SELL', 'BUY'],
  );
});

test('an unknown order receipt alerts immediately with no extra buy and keeps its reservation', async (t) => {
  const { inbox, control, plan, owner, state } = await setup(t);
  const { runTradingWithNotifications, recoverTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  inbox.orderReply = (_body, res) => res.destroy();
  inbox.reply = (_body, res) => res.destroy();
  const orders = await runTradingWithNotifications(control, plan, control.snapshot(), owner);
  assert.equal(orders[0].status, 'acceptance_unknown');
  assert.deepEqual(
    inbox.requests.map(({ path }) => path),
    ['/api/v1/orders', '/notifications'],
  );
  const record = state();
  assert.equal(record.attempts.length, 1);
  assert.deepEqual(record.notifications.immediate.reasons, ['order_fault']);
  assert.equal(record.notifications.immediate.status, 'unknown');
  assert.deepEqual(record.control.failures, ['notification']);
  inbox.reply = (_body, res) => res.writeHead(202).end();
  assert.equal(await recoverTradingNotifications(control), false);
  assert.deepEqual(state().control.failures, ['notification']);
  assert.equal(state().attempts[0].receipt.status, 'acceptance_unknown');
});

test('a known channel outage allows only a proven reduction and never overrides a harder stop', async (t) => {
  for (const mode of ['approved', 'unapproved', 'stopped']) {
    const { inbox, control, owner, state, run } = await setup(t);
    const refresh = owner.refresh;
    owner.refresh = () => {
      const check = refresh();
      const evidence = {};
      applyLoss(control.scope, evidence, 30, mode !== 'unapproved');
      return { ...check, reduction: evidence.reduction };
    };
    ownerStore.recordTradingNotificationOutage(control);
    assert.equal(state().notifications.immediate.status, 'outage');
    if (mode === 'stopped') ownerStore.recordTradingFailure(control, 'supervision');
    await run();
    assert.deepEqual(
      inbox.requests.map(({ body }) => body.side),
      mode === 'approved' ? ['SELL'] : [],
    );
  }
});

test('recovery needs fresh channel acceptance and a reconciled account with no other restriction', async (t) => {
  const { inbox, control, state, run } = await setup(t);
  const { recoverTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const initial = control.snapshot;
  ownerStore.recordTradingNotificationOutage(control);
  const revision = state().control.revision;
  assert.equal(
    await ownerStore.recoverTradingControl(control, revision, { notification: 'accepted' }),
    false,
  );
  inbox.reply = (_body, res) => res.writeHead(408).end();
  assert.equal(await recoverTradingNotifications(control), false);
  assert.equal(state().notifications.immediate.status, 'unknown');
  inbox.reply = (_body, res) => res.writeHead(202).end();
  control.snapshot = () => ({ ...initial(), cash: { ...initial().cash, status: 'error' } });
  assert.equal(await recoverTradingNotifications(control), false);
  assert.deepEqual(state().control.failures, ['notification']);
  control.snapshot = initial;
  control.snapshot = () => {
    control.notificationChannel = {
      ...inbox.channel,
      recipient: 'synthetic-new-inbox',
      approval: { ...inbox.channel.approval, recipient: 'synthetic-new-inbox' },
    };
    return initial();
  };
  assert.equal(await recoverTradingNotifications(control), false);
  assert.equal(inbox.requests.at(-1).body.recipient, 'synthetic-inbox');
  control.snapshot = initial;
  assert.equal(await recoverTradingNotifications(control), true);
  assert.equal(inbox.requests.at(-1).body.recipient, 'synthetic-new-inbox');
  assert.equal(state().notifications.immediate.status, 'accepted');
  assert.deepEqual(state().control.failures, []);
  assert.deepEqual(
    (await run()).map(({ status }) => status),
    ['accepted', 'accepted'],
  );
});

async function consoleFor(t, control, report) {
  const { accountId, strategyVersion } = control.scope;
  const passphrase = randomBytes(24).toString('hex');
  const server = await startTradingConsole({
    passphrase,
    approvedAccountId: accountId,
    readStatus: () => ({
      accountId,
      strategyVersion,
      approvedStrategyVersion: strategyVersion,
      mode: 'paper',
      accountLabel: '합성 계좌',
      supervision: 'not_required',
      restrictions: [],
    }),
    control,
    forwardReport: { ...report, retentionDays: 3000 },
  });
  t.after(() => server[Symbol.asyncDispose]());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (path, form, cookie) =>
    fetch(origin + path, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams(form),
      headers: { origin, ...(cookie && { cookie }) },
    });
  const login = await post('/session', { password: passphrase });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const get = (path, authorized = true) =>
    fetch(origin + path, { headers: authorized ? { cookie } : {} });
  const action = async (action) => {
    const page = await (await get('/')).text();
    const fields = Object.fromEntries(
      [...page.matchAll(/<input type="hidden" name="(nonce|revision)" value="([^"]+)"/g)].map(
        ([, key, value]) => [key, value],
      ),
    );
    return post('/control', { ...fields, action }, cookie);
  };
  return { get, action };
}

test('authenticated stop cancels only its own open buy and the receiver cannot resume orders', async (t) => {
  const setupResult = await setup(t);
  const { inbox, control, state, run } = setupResult;
  const app = await consoleFor(t, control, reportFor(t, setupResult));
  const report = await (await app.get('/reports.json')).json();
  assert.equal(report.days[0].ai, 'failed');
  assert.notEqual((await app.get('/reports.json', false)).status, 200);
  await run();
  const current = control.snapshot();
  const buy = current.orders.data.find(({ side }) => side === 'BUY');
  buy.cancellable = true;
  buy.buyHold.remainingPrincipal = '160';
  control.snapshot = () => current;
  inbox.reply = (_body, res) => res.writeHead(202).end('{"action":"resume"}');
  assert.equal((await app.action('stop')).status, 303);
  assert.equal(state().control.manual, true);
  assert.deepEqual(
    inbox.requests.slice(2).map(({ path }) => path),
    ['/cancel', '/notifications'],
  );
  assert.deepEqual(inbox.requests[2].body, {
    accountId: control.scope.accountId,
    orderId: 'BUY',
    remainingPrincipal: '160',
  });
  assert.deepEqual(inbox.requests[3].body, {
    recipient: 'synthetic-inbox',
    text: '긴급 확인이 필요합니다.',
  });
  const status = await (await app.get('/status')).json();
  assert.deepEqual(status.control.notification.reasons, ['control_stopped']);
  assert.equal(status.control.notification.delivery, 'accepted');
  assert.equal(status.control.notification.receipt, 'unconfirmed');
  assert.notEqual((await app.get('/status', false)).status, 200);
  assert.match(await (await app.get('/')).text(), /전달 서비스 수락/);
  assert.equal((await run())[0].reason, 'emergency_stop');
  ownerStore.recordTradingNotificationOutage(control);
  const { recoverTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  assert.equal(await recoverTradingNotifications(control), false);
  assert.equal(state().control.manual, true);
  assert.deepEqual(state().control.failures, ['notification']);
  assert.equal((await app.action('resume')).status, 303);
  assert.equal(state().control.manual, false);
  const resumed = await (await app.get('/status')).json();
  assert.deepEqual(resumed.control.notification.reasons, ['control_resumed']);
  assert.equal(inbox.requests.filter(({ path }) => path === '/notifications').length, 3);
  assert.deepEqual(state().control.failures, []);
});

test('a confirmed 10 percent loss is an immediate warning with no financial fields', async (t) => {
  const { inbox, control, owner, state } = await setup(t);
  const { monitorTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const initial = control.snapshot();
  initial.cash.data.USD = '800';
  initial.usdPower.data[0].cashBuyingPower = '800';
  control.snapshot = () => initial;
  const day = owner.refresh().risk.day;
  day.account.cashUsdCents = 80000n;
  day.account.availableUsdCents = 80000n;
  assert.equal(await monitorTradingNotifications(control, day), 'accepted');
  assert.deepEqual(state().notifications.immediate.reasons, ['risk_changed']);
  assert.equal(simulateTradingRisk(control.scope, [], state().journal).stage, 10);
  assert.deepEqual(
    inbox.requests.map(({ body }) => body),
    [{ recipient: 'synthetic-inbox', text: '긴급 확인이 필요합니다.' }],
  );
  assert.equal(await monitorTradingNotifications(control, day), null);
  assert.equal(inbox.requests.length, 1);
});

test('termination during immediate delivery keeps the buy hold and does not replay the attempt', async (t) => {
  const { inbox, control, state, run } = await setup(t);
  const { monitorTradingNotifications, recoverTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const snapshot = control.snapshot();
  ownerStore.reconcileTradingOwner(
    control.directory,
    control.scope,
    { ...snapshot, cash: { ...snapshot.cash, status: 'error' } },
    control.now(),
  );
  const requestArrived = Promise.withResolvers();
  inbox.reply = () => requestArrived.resolve();
  const script = new URL('../scripts/trading-order-owner.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { deliverTradingImmediateNotification } from ${JSON.stringify(script)};
    const source = JSON.parse(process.argv[1]);
    source.scope.initialKrw = BigInt(source.scope.initialKrw);
    source.now = () => source.time;
    await deliverTradingImmediateNotification(source);
  `,
      JSON.stringify({
        ...control,
        scope: { ...control.scope, initialKrw: String(control.scope.initialKrw) },
        time: control.now(),
      }),
    ],
    { env: {}, stdio: 'ignore' },
  );
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await exit;
  });
  await Promise.race([
    requestArrived.promise,
    exit.then(() => assert.fail('sender exited before request')),
  ]);
  assert.equal((await run())[0].reason, 'owner_busy');
  assert.equal(child.kill('SIGKILL'), true);
  assert.deepEqual(await exit, [null, 'SIGKILL']);
  assert.equal(state().notifications.immediate.status, 'sending');
  assert.equal(await monitorTradingNotifications(control), null);
  assert.ok((await run()).every(({ status }) => status === 'held'));
  assert.deepEqual(
    inbox.requests.map(({ path }) => path),
    ['/notifications'],
  );
  inbox.reply = (_body, res) => res.writeHead(202).end();
  assert.equal(await recoverTradingNotifications(control), true);
  assert.equal(state().notifications.immediate.status, 'accepted');
  assert.equal(inbox.requests.length, 2);
});

test('the receiver cannot redirect a message and lack of urgent approval leaves a durable hold', async (t) => {
  const { inbox, control, state, run } = await setup(t);
  const { monitorTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const initial = control.snapshot;
  control.snapshot = () => {
    throw new Error('synthetic account read failed');
  };
  inbox.reply = (_body, res) =>
    res
      .writeHead(307, {
        Location: `http://127.0.0.1:${inbox.channel.port}/unexpected`,
      })
      .end();
  await assert.rejects(monitorTradingNotifications(control), /synthetic account read failed/);
  assert.equal(state().notifications.immediate.status, 'unknown');
  assert.deepEqual(
    inbox.requests.map(({ path }) => path),
    ['/notifications'],
  );
  ownerStore.recordTradingNotificationOutage(control);
  control.notificationChannel = { ...inbox.channel, approval: undefined };
  const { recoverTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  control.snapshot = initial;
  assert.equal(await recoverTradingNotifications(control), false);
  assert.equal(state().notifications.immediate.status, 'unapproved');
  assert.ok((await run()).every(({ status }) => status === 'held'));
  assert.deepEqual(
    inbox.requests.map(({ path }) => path),
    ['/notifications'],
  );
});

async function notificationAccounts(t) {
  const first = await setup(t);
  const second = await setup(t);
  const other = {
    ...second.control,
    scope: { ...second.control.scope, accountId: 'synthetic-second' },
  };
  other.notificationChannel.recipient = other.notificationChannel.approval.recipient =
    'synthetic-second';
  ownerStore.initializeTradingOwner(
    other.directory,
    other.scope,
    simulateTradingRisk(other.scope, []).journal,
    { notifications: true },
  );
  ownerStore.recordTradingFailure(other, 'control');
  const readOther = () => ownerStore.readTradingOwner(other.directory, other.scope);
  return { first, second, other, readOther };
}

test('a pending snapshot cannot move a fault, a notification or a reconciliation to a different account', async (t) => {
  const { monitorTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const { first, second, other, readOther } = await notificationAccounts(t);
  const before = readOther();
  for (const fail of [true, false]) {
    const pending = Promise.withResolvers();
    const source = {
      ...first.control,
      scope: structuredClone(first.control.scope),
      notificationChannel: structuredClone(first.control.notificationChannel),
      snapshot: () => pending.promise,
    };
    const run = monitorTradingNotifications(source);
    source.directory = other.directory;
    Object.assign(source.scope, other.scope);
    Object.assign(source.notificationChannel.approval, other.notificationChannel.approval);
    source.notificationChannel.port = other.notificationChannel.port;
    source.notificationChannel.recipient = other.notificationChannel.recipient;
    if (fail) pending.reject(new Error('read failed'));
    else pending.resolve(first.control.snapshot());
    await assert.rejects(run, fail ? /read failed/ : /source_changed/);
    assert.equal(first.state().mismatch, true);
    assert.deepEqual(first.state().notifications.immediate.reasons, ['account_fault']);
    assert.deepEqual(
      first.inbox.requests.map((r) => r.body),
      [{ recipient: 'synthetic-inbox', text: '긴급 확인이 필요합니다.' }],
    );
    assert.deepEqual(second.inbox.requests, []);
    assert.deepEqual(readOther(), before);
  }
  assert.equal(await monitorTradingNotifications(first.control), null);
  assert.equal(first.state().mismatch, false);
  assert.equal(first.inbox.requests.length, 1);
});

test('an order pre-flush cannot replace a pre-transfer loss while awaiting delivery', async (t) => {
  const { runTradingWithNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const { control, owner, plan, inbox, state } = await setup(t);
  ownerStore.recordTradingFailure(control, 'control');
  const {
    snapshot,
    risk: { day },
  } = owner.refresh();
  day.flows = [{ kind: 'cash', beforeKrwE4: 7000000000n, amountKrwE4: 100000000n }];
  inbox.reply = (_body, res) => {
    day.flows[0].beforeKrwE4 = 10000000000n;
    res.writeHead(202).end();
  };
  await runTradingWithNotifications(control, plan, snapshot, { ...owner, riskDay: day });
  assert.equal(simulateTradingRisk(control.scope, [], state().journal).stage, 30);
  assert.deepEqual(
    inbox.requests.map((request) => request.path),
    ['/notifications', '/notifications'],
  );
});

for (const mode of [
  'flush',
  'recover',
  'before orders',
  'during refresh',
  'callback',
  'recipient',
]) {
  test(`delayed notification workflow cannot switch accounts or callbacks (${mode})`, async (t) => {
    const { flushTradingNotifications, recoverTradingNotifications, runTradingWithNotifications } =
      await import('../scripts/trading-notification-workflow.ts');
    const { first, second, other, readOther } = await notificationAccounts(t);
    const source = {
      ...first.control,
      scope: structuredClone(first.control.scope),
      notificationChannel: structuredClone(first.control.notificationChannel),
    };
    const before = readOther();
    let reads = 0;
    const input = source.snapshot();
    source.snapshot = () => {
      reads++;
      throw new Error('unexpected reconciliation');
    };
    function switchSource() {
      if (mode === 'callback') {
        source.snapshot = () => {
          reads++;
          throw new Error('wrong callback');
        };
        return;
      }
      Object.assign(source.notificationChannel.approval, other.notificationChannel.approval);
      source.notificationChannel.port = other.notificationChannel.port;
      source.notificationChannel.recipient = other.notificationChannel.recipient;
      if (mode === 'recipient') return;
      source.directory = other.directory;
      Object.assign(source.scope, other.scope);
    }
    if (mode === 'during refresh') {
      first.owner.refresh = () => {
        switchSource();
        throw new Error('refresh failed');
      };
    } else {
      if (mode !== 'before orders') ownerStore.recordTradingNotificationOutage(source);
      if (mode !== 'recover') ownerStore.recordTradingFailure(source, 'control');
      first.inbox.reply = (_body, res) => {
        switchSource();
        res.writeHead(202).end();
      };
    }
    const run = () => runTradingWithNotifications(source, first.plan, input, first.owner);
    if (mode === 'recover') assert.equal(await recoverTradingNotifications(source), false);
    else if (mode === 'before orders') await assert.rejects(run(), /source_changed/);
    else if (mode === 'during refresh') await run();
    else assert.equal(await flushTradingNotifications(source), 'accepted');
    assert.equal(reads, 0);
    assert.deepEqual(second.inbox.requests, []);
    assert.deepEqual(readOther(), before);
    assert.deepEqual(first.state().attempts, []);
    if (mode === 'during refresh') {
      assert.equal(first.state().notifications.immediate.status, 'pending');
      assert.deepEqual(first.inbox.requests, []);
    } else {
      assert.equal(first.state().notifications.immediate.status, 'accepted');
      assert.equal(first.inbox.requests.length, 1);
      if (mode !== 'before orders')
        assert.ok(first.state().control.failures.includes('notification'));
    }
  });
}

for (const [rate, stage, stop] of [
  [800, 20, 'buy_stop'],
  [700, 30, 'strategy_stop'],
]) {
  test(`monitoring and pre-send repair preserve the same ${stage}% loss through rebound`, async (t) => {
    const { monitorTradingNotifications, runTradingWithNotifications } = await import(
      '../scripts/trading-notification-workflow.ts'
    );
    for (const path of ['monitor', 'pre-send']) {
      const { control, owner, plan, state, inbox } = await setup(t);
      const refresh = owner.refresh;
      const original = refresh();
      const day = original.risk.day;
      await monitorTradingNotifications(control, { ...day, flows: null });
      assert.equal(state().journal.pendingDate, day.date, path);
      assert.deepEqual(controlStatus(control.scope, state()).reasons, ['risk_unconfirmed'], path);
      assert.equal(inbox.requests.length, 1, path);

      owner.refresh = () => {
        const check = refresh();
        check.snapshot.exchange.data = String(rate);
        check.risk.day.account.krwPerUsdHundredths = BigInt(rate * 100);
        check.risk.journal = simulateTradingRisk(control.scope, [check.risk.day]).journal;
        return check;
      };
      if (path === 'monitor') {
        await monitorTradingNotifications(control, owner.refresh().risk.day);
      } else {
        await runTradingWithNotifications(control, plan, original.snapshot, owner);
      }
      const confirmed = state();
      assert.equal(confirmed.journal.pendingDate, null, path);
      assert.deepEqual(controlStatus(control.scope, confirmed).reasons, [stop], path);
      assert.deepEqual(confirmed.notifications.immediate.reasons, ['risk_changed'], path);
      assert.equal(confirmed.notifications.immediate.status, 'accepted', path);
      assert.equal(inbox.requests.length, 2, path);

      const fresh = executionFixture(inbox.channel.port);
      const restarted = {
        ...control,
        scope: fresh.plan.scope,
        now: fresh.owner.now,
        snapshot: () => fresh.owner.refresh().snapshot,
      };
      await monitorTradingNotifications(restarted, fresh.owner.refresh().risk.day);
      await monitorTradingNotifications(restarted, structuredClone(day));
      const saved = state();
      assert.deepEqual(saved.notifications.immediate, confirmed.notifications.immediate, path);
      const risk = controlStatus(control.scope, saved);
      assert.equal(risk.stage, stage, path);
      assert.deepEqual(risk.reasons, [stop], path);
      assert.equal(saved.journal.entries.length, 1, path);
      const [entry] = saved.journal.entries;
      assert.deepEqual(
        entry.intraday.map((mark) => mark.equityKrwE4),
        [String(rate * 10000000)],
        path,
      );
      assert.equal(entry.equityKrwE4, '10000000000', path);
      assert.deepEqual(
        inbox.requests.map((r) => r.path),
        ['/notifications', '/notifications'],
        path,
      );
    }
  });
}

test('a complete pre-send repair cannot bypass its pending risk notification', async (t) => {
  const { monitorTradingNotifications, flushTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const { control, owner, state, inbox, run } = await setup(t);
  const { day } = owner.refresh().risk;
  assert.equal(await monitorTradingNotifications(control, { ...day, flows: null }), 'accepted');
  const results = await run();
  assert.deepEqual(
    results.map((row) => row.reason),
    ['risk_restricted', 'risk_restricted'],
  );
  assert.equal(state().journal.pendingDate, null);
  assert.equal(state().notifications.immediate.status, 'pending');
  assert.deepEqual(state().attempts, []);
  assert.equal(await flushTradingNotifications(control), 'accepted');
  assert.deepEqual(
    inbox.requests.map(({ path }) => path),
    ['/notifications', '/notifications'],
  );
});

function persistLegacyNotice({ directory, scope }) {
  const digest = (value) => createHash('sha256').update(value).digest('hex');
  const db = new DatabaseSync(join(directory, `orders-${digest(scope.accountId)}.sqlite`));
  try {
    const stored = JSON.parse(db.prepare('SELECT data FROM owner WHERE id=1').get().data);
    assert.equal(stored.notifications.immediate.status, 'accepted');
    delete stored.notifications.observed.risk.crossings;
    const data = JSON.stringify(stored);
    db.prepare('UPDATE owner SET data=?, checksum=? WHERE id=1').run(data, digest(data));
  } finally {
    db.close();
  }
}

test('reopening an accepted legacy stop never replays it, and a new stop alerts once', async (t) => {
  const { monitorTradingNotifications, flushTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const { control, owner, state, inbox } = await setup(t);
  const {
    snapshot,
    risk: { day },
  } = owner.refresh();
  control.snapshot = () => snapshot;
  snapshot.exchange.data = '800';
  day.account.krwPerUsdHundredths = 80000n;
  assert.equal(await monitorTradingNotifications(control, day), 'accepted');
  const accepted = state();
  persistLegacyNotice(control);
  assert.equal(await flushTradingNotifications(control), null);
  assert.equal(await monitorTradingNotifications(control, day), null);
  assert.deepEqual(state().control, accepted.control);
  assert.deepEqual(state().notifications.immediate, accepted.notifications.immediate);
  assert.equal(simulateTradingRisk(control.scope, [], state().journal).stage, 20);
  assert.equal(inbox.requests.length, 1);
  snapshot.exchange.data = '700';
  day.account.krwPerUsdHundredths = 70000n;
  assert.equal(await monitorTradingNotifications(control, day), 'accepted');
  assert.equal(await monitorTradingNotifications(control, day), null);
  assert.equal(inbox.requests.length, 2);
});

test('the first new observation after a legacy warning can alert on a recovered 10 percent dip', async (t) => {
  const { monitorTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const { control, owner, state, inbox } = await setup(t);
  const {
    snapshot,
    risk: { day },
  } = owner.refresh();
  control.snapshot = () => snapshot;
  snapshot.exchange.data = '900';
  day.account.krwPerUsdHundredths = 90000n;
  assert.equal(await monitorTradingNotifications(control, day), 'accepted');
  snapshot.exchange.data = '1000';
  day.account.krwPerUsdHundredths = 100000n;
  assert.equal(await monitorTradingNotifications(control, day), 'accepted');
  persistLegacyNotice(control);
  day.flows = [{ kind: 'cash', beforeKrwE4: 9000000000n, amountKrwE4: 100000000n }];
  assert.equal(await monitorTradingNotifications(control, day), 'accepted');
  assert.equal(simulateTradingRisk(control.scope, [], state().journal).stage, 0);
  assert.equal(await monitorTradingNotifications(control, day), null);
  assert.equal(inbox.requests.length, 3);
});

test('a recovered transfer warning alerts once per new crossing through restart and replay', async (t) => {
  const { monitorTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  const { control, owner, state, inbox } = await setup(t);
  const day = owner.refresh().risk.day;
  const restarted = { ...control };
  const dip = { kind: 'cash', beforeKrwE4: 9000000000n, amountKrwE4: 100000000n };
  day.flows = [dip];
  assert.equal(await monitorTradingNotifications(control, day), 'accepted');
  assert.equal(simulateTradingRisk(control.scope, [], state().journal).stage, 0);
  assert.deepEqual(state().notifications.immediate.reasons, ['risk_changed']);
  assert.equal(await monitorTradingNotifications(restarted, structuredClone(day)), null);
  day.flows.push({ kind: 'securities', beforeKrwE4: 9100000000n, amountKrwE4: -100000000n });
  assert.equal(await monitorTradingNotifications(restarted, day), 'accepted');
  assert.equal(await monitorTradingNotifications(control, day), null);
  assert.equal(simulateTradingRisk(control.scope, [], state().journal).stage, 0);
  assert.deepEqual(
    inbox.requests.map(({ body }) => body),
    [
      { recipient: 'synthetic-inbox', text: '긴급 확인이 필요합니다.' },
      { recipient: 'synthetic-inbox', text: '긴급 확인이 필요합니다.' },
    ],
  );
});
