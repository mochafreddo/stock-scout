import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { startTradingConsole } from '../scripts/trading-console.ts';
import * as trading from '../scripts/trading-order-owner.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import { applyLoss, executionFixture } from './trading-execution-fixture.mjs';

async function setup(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'synthetic-control-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests = [];
  const receiver = createServer(async (request, response) => {
    const body = await json(request);
    requests.push(body);
    if (request.url === '/cancel')
      response.end(JSON.stringify({ orderId: body.orderId, status: 'accepted' }));
    else response.end(JSON.stringify({ result: { orderId: body.side } }));
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => receiver[Symbol.asyncDispose]());
  const { plan, owner } = executionFixture(receiver.address().port);
  const { scope } = plan;
  const { accountId, strategyVersion } = scope;
  trading.initializeTradingOwner(directory, scope, simulateTradingRisk(scope, []).journal);
  const status = {
    accountId,
    strategyVersion,
    approvedStrategyVersion: strategyVersion,
    mode: 'paper',
    accountLabel: '모의 계좌',
    supervision: 'not_required',
    restrictions: [],
  };
  const observe = owner.refresh;
  const source = {
    directory,
    scope,
    now: () => owner.now(),
    snapshot: () => observe().snapshot,
    async cancel(request) {
      const response = await fetch(`http://127.0.0.1:${receiver.address().port}/cancel`, {
        method: 'POST',
        body: JSON.stringify(request),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      return response.json();
    },
  };
  const run = (snapshot = owner.refresh().snapshot) =>
    trading.runTradingOwner(directory, plan, snapshot, owner);
  async function open() {
    const passphrase = randomBytes(24).toString('hex');
    const server = await startTradingConsole({
      passphrase,
      approvedAccountId: accountId,
      readStatus: () => status,
      control: source,
    });
    t.after(() => server.listening && server[Symbol.asyncDispose]());
    const origin = `http://127.0.0.1:${server.address().port}`;
    const post = (path, form, cookie = '') =>
      fetch(origin + path, {
        method: 'POST',
        headers: { origin, cookie },
        redirect: 'manual',
        body: new URLSearchParams(form),
      });
    const login = async () => {
      const response = await post('/session', { password: passphrase });
      assert.equal(response.status, 303);
      return response.headers.get('set-cookie').split(';')[0];
    };
    const cookie = await login();
    const get = (path) => fetch(origin + path, { headers: { cookie } });
    const html = async () => (await get('/')).text();
    const read = async () => (await (await get('/status')).json()).control;
    const send = async (form, session = cookie) => (await post('/control', form, session)).status;
    const form = async (action) => {
      const page = await html();
      const fields = Array.from(
        page.matchAll(/<input type="hidden" name="(\w+)" value="([^"]+)"/g),
      );
      return { ...Object.fromEntries(fields.map(([, key, value]) => [key, value])), action };
    };
    return { read, send, form, html, login, server };
  }
  return { open, owner, run, status, source, requests, port: receiver.address().port };
}

test('a durable authenticated stop during refresh wins over both pending signals and survives restart', async (t) => {
  const { open, run, owner, requests } = await setup(t);
  const app = await open();
  const stop = await app.form('stop');
  const refresh = owner.refresh;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const snapshot = refresh().snapshot;
  owner.refresh = async () => {
    started.resolve();
    await release.promise;
    return refresh();
  };
  const execution = run(snapshot);
  await Promise.race([
    started.promise,
    execution.then(() => assert.fail('execution ended before refresh')),
  ]);
  const response = await app.send(stop);
  release.resolve();
  const result = await execution;
  assert.equal(response, 303);
  assert.equal(result[0].reason, 'emergency_stop');
  assert.deepEqual(requests, []);
  await app.server[Symbol.asyncDispose]();
  const restarted = await open();
  assert.deepEqual((await restarted.read()).reasons, ['emergency_stop']);
  assert.match(await restarted.html(), /긴급 중지/);
});

test('only an explicit, current approval in the same session and approved scope releases manual stop', async (t) => {
  const { open, status, run, requests } = await setup(t);
  const app = await open();
  const stop = await app.form('stop');
  assert.equal(await app.send(stop, ''), 401);
  status.accountId = 'other';
  assert.equal(await app.send(stop), 403);
  status.accountId = 'synthetic-account';
  status.strategyVersion = 'different';
  assert.equal(await app.send(stop), 403);
  status.strategyVersion = status.approvedStrategyVersion;
  assert.equal(await app.send(stop), 303);
  const old = await app.form('resume');
  const fresh = await app.login();
  assert.equal(await app.send(old), 401);
  assert.equal(await app.send(old, fresh), 403);
  const next = await open();
  const stale = await next.form('resume');
  assert.equal(await next.send(await next.form('stop')), 303);
  assert.equal(await next.send(stale), 409);
  const resume = await next.form('resume');
  assert.equal(await next.send({ ...resume, accountId: 'other' }), 409);
  status.approvedStrategyVersion = null;
  assert.equal(await next.send(resume), 403);
  status.approvedStrategyVersion = status.strategyVersion;
  assert.equal((await run())[0].reason, 'emergency_stop');
  assert.deepEqual(requests, []);
  assert.match(await next.html(), /value="resume"/);
  assert.equal(await next.send(resume), 303);
  assert.equal(await next.send(resume), 409);
  const control = await next.read();
  assert.deepEqual(control.reasons, []);
  assert.deepEqual(
    control.history.map((row) => row.action),
    ['stop', 'stop', 'resume'],
  );
  await run();
  assert.deepEqual(
    requests.map((row) => row.side),
    ['SELL', 'BUY'],
  );
});

test('stopping after dispatch cancels only the confirmed buy once and shows progress through restart and reconciliation', async (t) => {
  const { open, run, requests, source } = await setup(t);
  const app = await open();
  await run();
  const snapshot = source.snapshot();
  const buy = snapshot.orders.data[1];
  buy.cancellable = true;
  buy.buyHold.remainingPrincipal = '160';
  source.snapshot = () => snapshot;
  assert.equal(await app.send(await app.form('stop')), 303);
  assert.deepEqual(requests.slice(2), [
    { accountId: source.scope.accountId, orderId: 'BUY', remainingPrincipal: '160' },
  ]);
  const restarted = await open();
  const state = await restarted.read();
  assert.equal(state.orders[1].cancellation.status, 'accepted');
  assert.equal(state.orders[1].cancellation.reason, 'emergency_stop');
  assert.equal(state.orders[1].progress.reservedUsdCents, '16008');
  assert.equal(state.reconciledAt, source.now());
  assert.match(await restarted.html(), /취소 접수/);
  assert.doesNotMatch(await restarted.html(), /synthetic-account/);
  snapshot.orders.data.pop();
  await trading.monitorTradingControl(source);
  assert.deepEqual((await restarted.read()).reasons, ['emergency_stop', 'reconciliation_required']);
  snapshot.orders.data.push(buy);
  await trading.monitorTradingControl(source);
  assert.deepEqual((await restarted.read()).reasons, ['emergency_stop']);
  assert.equal(requests.length, 3);
});

test('overlapping failures require current recovery evidence and successful account reconciliation after manual release', async (t) => {
  const { source, open, run, requests } = await setup(t);
  const app = await open();
  assert.equal(await app.send(await app.form('stop')), 303);
  const stale = await app.form('resume');
  trading.recordTradingFailure(source, 'notification');
  const before = await app.read();
  trading.recordTradingFailure(source, 'control');
  assert.equal(await app.send(stale), 409);
  const restarted = await open();
  const active = await restarted.read();
  assert.deepEqual(active.reasons, ['emergency_stop', 'notification', 'control']);
  assert.match(await restarted.html(), /긴급 알림/);
  const evidence = { notification: 'accepted', control: 'verified' };
  assert.equal(await trading.recoverTradingControl(source, active.revision, evidence), false);
  assert.equal(await restarted.send(await restarted.form('resume')), 303);
  const current = await restarted.read();
  assert.deepEqual(current.reasons, ['notification', 'control']);
  assert.equal(await trading.recoverTradingControl(source, before.revision, evidence), false);
  assert.equal(
    await trading.recoverTradingControl(source, current.revision, { control: 'verified' }),
    false,
  );
  assert.equal(
    await trading.recoverTradingControl(source, current.revision, {
      ...evidence,
      notification: 'unknown',
    }),
    false,
  );
  const observe = source.snapshot;
  source.snapshot = () => {
    const bad = observe();
    bad.cash.data.USD = '5';
    return bad;
  };
  assert.equal(await trading.recoverTradingControl(source, current.revision, evidence), false);
  assert.deepEqual((await restarted.read()).reasons, [
    'notification',
    'control',
    'reconciliation_required',
  ]);
  assert.equal((await run())[0].reason, 'control');
  assert.deepEqual(requests, []);
  source.snapshot = observe;
  assert.equal(
    await trading.recoverTradingControl(source, (await restarted.read()).revision, evidence),
    true,
  );
  assert.deepEqual((await restarted.read()).reasons, []);
  await run();
  assert.deepEqual(
    requests.map((r) => r.side),
    ['SELL', 'BUY'],
  );
});

for (const stage of [20, 30]) {
  test(
    'monitor and review ' +
      stage +
      '% loss under manual stop without clearing the other restriction',
    async (t) => {
      const { source, owner, open, run, requests } = await setup(t);
      const app = await open();
      assert.equal(await app.send(await app.form('stop')), 303);
      const stale = await app.form('resume');
      const { day } = owner.refresh().risk;
      const snapshot = source.snapshot();
      const rate = 1000 - stage * 10;
      snapshot.exchange.data = String(rate);
      day.account.krwPerUsdHundredths = BigInt(rate * 100);
      source.snapshot = () => snapshot;
      await trading.monitorTradingControl(source, day);
      const reason = stage === 20 ? 'buy_stop' : 'strategy_stop';
      assert.deepEqual((await app.read()).reasons, ['emergency_stop', reason]);
      assert.equal(await app.send(stale), 409);
      assert.equal(await app.send(await app.form('resume')), 303);
      assert.deepEqual((await app.read()).reasons, [reason]);
      const approval = await app.form('approve_reset');
      assert.equal(await app.send(approval), 409);
      assert.match(await app.html(), /새 기준점/);
      assert.equal(
        await app.send({
          ...approval,
          revalidated: 'yes',
          ...(stage === 20 ? { causeReviewed: 'yes', validityReviewed: 'yes' } : {}),
        }),
        303,
      );
      assert.equal(await app.send({ ...approval, revalidated: 'yes' }), 409);
      const restarted = await open();
      const state = await restarted.read();
      assert.deepEqual(state.reasons, []);
      assert.equal(state.reviews[0].stage, stage);
      assert.equal(state.reviews[0].result, 'reset');
      assert.deepEqual(state.reviews[0].reset.lossKrwE4, [
        '1000000000',
        '2000000000',
        '3000000000',
      ]);
      assert.match(await restarted.html(), /재검증.*승인/);
      assert.deepEqual(requests, []);
      assert.equal((await run())[0].reason, 'risk_unconfirmed');
    },
  );
}

test('a failed stop write is never acknowledged and a working store retains the recording fault until verified', async (t) => {
  const { source, open, run, requests } = await setup(t);
  const app = await open();
  const stop = await app.form('stop');
  const fault = t.mock.method(
    StatementSync.prototype,
    'run',
    () => {
      throw new Error('synthetic disk fault');
    },
    { times: 1 },
  );
  assert.equal(await app.send(stop), 503);
  fault.mock.restore();
  const restarted = await open();
  const state = await restarted.read();
  assert.deepEqual(state.reasons, ['records']);
  assert.equal((await run())[0].reason, 'records');
  assert.deepEqual(requests, []);
  assert.equal(
    await trading.recoverTradingControl(source, state.revision, { records: 'verified' }),
    true,
  );
  assert.equal(await restarted.send(await restarted.form('stop')), 303);
  const outage = t.mock.method(StatementSync.prototype, 'run', () => {
    throw new Error('synthetic disk full');
  });
  assert.equal(await restarted.send(await restarted.form('resume')), 503);
  assert.equal((await run())[0].reason, 'record_failed');
  outage.mock.restore();
  assert.deepEqual((await restarted.read()).reasons, ['emergency_stop']);
  assert.deepEqual(requests, []);
});

function allowReduction(owner, scope) {
  const refresh = owner.refresh;
  const evidence = {};
  applyLoss(scope, evidence, 30, true);
  owner.refresh = () => ({ ...refresh(), reduction: evidence.reduction });
}

test('only a preapproved reduction passes an alert outage, hard stops block even that sale', async (t) => {
  for (const cause of ['notification', 'control', 'records', 'supervision', 'manual']) {
    const { source, open, run, owner, requests } = await setup(t);
    allowReduction(owner, source.scope);
    const app = await open();
    trading.recordTradingFailure(source, 'notification');
    if (cause === 'manual') assert.equal(await app.send(await app.form('stop')), 303);
    else if (cause !== 'notification') trading.recordTradingFailure(source, cause);
    await run();
    assert.deepEqual(
      requests.map((row) => row.side),
      cause === 'notification' ? ['SELL'] : [],
    );
  }
  const { source, run, requests } = await setup(t);
  trading.recordTradingFailure(source, 'notification');
  await run();
  assert.deepEqual(requests, []);
});

test('while a submission owns the lock the console cannot acknowledge a stop, then a stop before the buy wins', async (t) => {
  const { owner, open, run, requests } = await setup(t);
  const app = await open();
  const stop = await app.form('stop');
  const submit = owner.submit;
  const refresh = owner.refresh;
  let busy;
  let applied;
  owner.submit = async (order) => {
    busy = await app.send(stop);
    return submit(order);
  };
  owner.refresh = async () => {
    if (requests.length) applied = await app.send(await app.form('stop'));
    return refresh();
  };
  await run(refresh().snapshot);
  assert.equal(busy, 503);
  assert.equal(applied, 303);
  assert.deepEqual(
    requests.map((row) => row.side),
    ['SELL'],
  );
  assert.deepEqual((await app.read()).reasons, ['emergency_stop']);
});

test('pre-stop refresh cannot be reused after stop and resume, even with valid reduction evidence', async (t) => {
  const { owner, source, open, run, requests } = await setup(t);
  allowReduction(owner, source.scope);
  const app = await open();
  const refresh = owner.refresh;
  owner.refresh = async () => {
    const refreshed = refresh();
    assert.equal(await app.send(await app.form('stop')), 303);
    assert.equal(await app.send(await app.form('resume')), 303);
    return refreshed;
  };
  const result = await run(refresh().snapshot);
  assert.equal(result[0].reason, 'control_changed');
  assert.deepEqual(requests, []);
});

test('expiring detail while offline never clears active restrictions or makes a prior resume valid', async (t) => {
  const { owner, open, run, source, requests } = await setup(t);
  const app = await open();
  assert.equal(await app.send(await app.form('stop')), 303);
  const stale = await app.form('resume');
  trading.recordTradingFailure(source, 'supervision');
  owner.now = () => '2026-12-12T13:45:00Z';
  trading.expireTradingControlHistory(source, '2026-01-01T00:00:00Z');
  assert.equal(await app.send(stale), 409);
  const restarted = await open();
  const { reasons, history } = await restarted.read();
  assert.deepEqual(history, []);
  assert.deepEqual(reasons, ['emergency_stop', 'supervision']);
  assert.equal((await run())[0].reason, 'emergency_stop');
  assert.deepEqual(requests, []);
});

test('repeated monitoring of the same loss is idempotent and a rebound still requires a scoped review', async (t) => {
  const { owner, open, source } = await setup(t);
  const app = await open();
  const { day } = owner.refresh().risk;
  const observe = source.snapshot;
  source.snapshot = () => {
    const snapshot = observe();
    snapshot.exchange.data = '800';
    return snapshot;
  };
  day.account.krwPerUsdHundredths = 80000n;
  await trading.monitorTradingControl(source, day);
  const first = await app.read();
  await trading.monitorTradingControl(source, day);
  assert.equal((await app.read()).revision, first.revision);
  owner.now = () => '2025-10-01T13:45:00Z';
  source.snapshot = observe;
  const today = owner.refresh().risk.day;
  today.date = '2025-10-01';
  await trading.monitorTradingControl(source, today);
  const form = await app.form('approve_loss');
  const review = { ...form, causeReviewed: 'yes', validityReviewed: 'yes' };
  assert.equal(await app.send({ ...form, causeReviewed: 'yes' }), 409);
  assert.equal(await app.send({ ...review, revision: first.revision }), 409);
  assert.deepEqual((await app.read()).reasons, ['buy_stop']);
  assert.equal(await app.send(review), 303);
  assert.deepEqual((await app.read()).reasons, []);
  assert.equal((await app.read()).reviews[0].result, 'resumed');
});

test('a basis reset requires a fresh reconciliation at the reviewed value, even on the same date', async (t) => {
  const { source, owner, open } = await setup(t);
  const app = await open();
  const { day } = owner.refresh().risk;
  const snapshot = source.snapshot();
  source.snapshot = () => snapshot;
  day.account.krwPerUsdHundredths = 70000n;
  snapshot.exchange.data = '700';
  await trading.monitorTradingControl(source, day);
  const approval = { ...(await app.form('approve_reset')), revalidated: 'yes' };
  snapshot.exchange.data = '600';
  assert.equal(await app.send(approval), 409);
  assert.deepEqual((await app.read()).reviews, []);
  assert.ok((await app.read()).reasons.includes('strategy_stop'));
});

test('a final supervision veto blocks a preapproved reduction and leaves the receipt unsent', async (t) => {
  const { source, owner, open, run, requests } = await setup(t);
  allowReduction(owner, source.scope);
  trading.recordTradingFailure(source, 'notification');
  const app = await open();
  owner.authorize = () => false;
  assert.equal((await run())[0].reason, 'dispatch_blocked');
  assert.deepEqual(requests, []);
  assert.equal((await app.read()).orders[0].status, 'not_sent');
});

test('a session replaced during fresh loss review cannot commit approval', async (t) => {
  const { open, source, owner } = await setup(t);
  const app = await open();
  const { day } = owner.refresh().risk;
  const snapshot = source.snapshot();
  source.snapshot = () => snapshot;
  snapshot.exchange.data = '700';
  day.account.krwPerUsdHundredths = 70000n;
  await trading.monitorTradingControl(source, day);
  const form = await app.form('approve_reset');
  source.snapshot = async () => {
    await app.login();
    return snapshot;
  };
  assert.equal(await app.send({ ...form, revalidated: 'yes' }), 403);
  const restarted = await open();
  assert.deepEqual((await restarted.read()).reasons, ['strategy_stop']);
});

test('a failed refresh after a durable stop remains visible until monitoring reconciles', async (t) => {
  const { source, open, owner, run, requests } = await setup(t);
  const app = await open();
  const observe = source.snapshot;
  source.snapshot = () => {
    throw new Error('synthetic snapshot failure');
  };
  assert.equal(await app.send(await app.form('stop')), 202);
  const restarted = await open();
  assert.deepEqual((await restarted.read()).reasons, ['emergency_stop', 'reconciliation_required']);
  source.snapshot = observe;
  await trading.monitorTradingControl(source);
  assert.deepEqual((await restarted.read()).reasons, ['emergency_stop']);
  allowReduction(owner, source.scope);
  await run();
  assert.deepEqual(requests, []);
});

test('a displayed emergency stop survives a risk update once in its authenticated session', async (t) => {
  const { open, source, owner } = await setup(t);
  const app = await open();
  const stop = await app.form('stop');
  await trading.monitorTradingControl(source, owner.refresh().risk.day);
  assert.notEqual((await app.read()).revision, stop.revision);
  assert.equal(await app.send({ ...stop, nonce: 'invalid' }), 403);
  assert.equal(await app.send({ ...stop, revision: 'invalid' }), 409);
  assert.equal(await app.send(stop), 303);
  const state = await app.read();
  assert.deepEqual(state.reasons, ['emergency_stop']);
  assert.equal(await app.send(stop), 409);
  assert.deepEqual(await app.read(), state);
  assert.equal(await app.send({ ...stop, action: 'resume' }), 409);
  assert.equal(await app.send(await app.form('resume')), 303);
  assert.equal(await app.send(stop), 409);
  assert.deepEqual((await app.read()).reasons, []);
});

test('intraday losses survive rebound and restart without counting flows twice or erasing a reset', async (t) => {
  const { source, owner, open } = await setup(t);
  const app = await open();
  const snapshot = source.snapshot();
  source.snapshot = () => snapshot;
  const { day } = owner.refresh().risk;
  day.flows = [{ kind: 'cash', beforeKrwE4: 10000000000n, amountKrwE4: 1000000000n }];
  async function observe(rate) {
    snapshot.exchange.data = String(rate);
    day.account.krwPerUsdHundredths = BigInt(rate * 100);
    await trading.monitorTradingControl(source, day);
  }
  await observe(1100);
  await observe(900);
  assert.deepEqual((await app.read()).reasons, ['buy_stop']);
  await observe(800);
  assert.deepEqual((await app.read()).reasons, ['strategy_stop']);
  await observe(1100);
  const restarted = await open();
  assert.deepEqual((await restarted.read()).reasons, ['strategy_stop']);
  assert.equal(
    await restarted.send({ ...(await restarted.form('approve_loss')), revalidated: 'yes' }),
    303,
  );
  await observe(800);
  assert.deepEqual((await restarted.read()).reasons, ['strategy_stop']);
  assert.equal(
    await restarted.send({ ...(await restarted.form('approve_reset')), revalidated: 'yes' }),
    303,
  );
  await observe(500);
  const state = await restarted.read();
  assert.deepEqual(state.reasons, ['strategy_stop']);
  assert.deepEqual(
    state.reviews.map((review) => review.result),
    ['resumed', 'reset'],
  );
  const { journal } = trading.readTradingOwner(source.directory, source.scope);
  assert.equal(journal.entries.length, 1);
  assert.equal(simulateTradingRisk(source.scope, [], journal).pnlKrwE4, -6000000000n);
  day.flows = [];
  await observe(1100);
  assert.ok((await restarted.read()).reasons.includes('reconciliation_required'));
});

test('a confirmed loss during pre-send refresh remains binding on the next refresh and restart', async (t) => {
  const { source, owner, open, run, requests } = await setup(t);
  const refresh = owner.refresh;
  await trading.monitorTradingControl(source, refresh().risk.day);
  owner.refresh = (id) => {
    const check = refresh();
    if (id?.startsWith('NYSE:E')) {
      check.snapshot.exchange.data = '700';
      check.risk.day.account.krwPerUsdHundredths = 70000n;
      check.risk.journal = simulateTradingRisk(source.scope, [check.risk.day]).journal;
    }
    return check;
  };
  const results = await run();
  assert.deepEqual(requests, []);
  assert.deepEqual(
    results.map((row) => row.reason),
    ['risk_restricted', 'risk_restricted'],
  );
  await trading.monitorTradingControl(source, refresh().risk.day);
  const restarted = await open();
  assert.deepEqual((await restarted.read()).reasons, ['strategy_stop']);
});

for (const [rate, orders, reasons] of [
  [700, [], ['strategy_stop']],
  [800, ['SELL'], ['buy_stop']],
  [1000, ['SELL', 'BUY'], []],
]) {
  test(`pre-send refresh repairs today's missing flows at FX ${rate} and preserves restrictions after rebound`, async (t) => {
    const { source, owner, open, run, requests } = await setup(t);
    const refresh = owner.refresh;
    const { day } = refresh().risk;
    await trading.monitorTradingControl(source, { ...day, flows: null });
    owner.refresh = (id) => {
      const check = refresh();
      if (id?.startsWith('NYSE:E')) {
        check.snapshot.exchange.data = String(rate);
        check.risk.day.account.krwPerUsdHundredths = BigInt(rate * 100);
        check.risk.journal = simulateTradingRisk(source.scope, [check.risk.day]).journal;
      }
      return check;
    };
    const results = await run();
    assert.deepEqual(
      requests.map((order) => order.side),
      orders,
    );
    assert.deepEqual(
      results.map((row) => row.reason ?? row.status),
      [
        orders.length ? 'accepted' : 'risk_restricted',
        orders.length === 2 ? 'accepted' : 'risk_restricted',
      ],
    );
    const saved = trading.readTradingOwner(source.directory, source.scope);
    assert.equal(saved.journal.pendingDate, null);
    assert.equal(saved.deferredRisk, undefined);
    await trading.monitorTradingControl(source, day);
    const restarted = await open();
    assert.deepEqual((await restarted.read()).reasons, reasons);
  });
}

for (const correction of [
  'complete',
  'rewritten flow',
  'wrong account',
  'wrong journal',
  'review',
  'wrong valuation',
]) {
  test(`pre-send repair checks deferred transfers and prior history (${correction})`, async (t) => {
    const { source, owner, requests, run } = await setup(t);
    const { now, refresh } = owner;
    owner.now = () => '2025-09-29T13:45:00Z';
    const yesterday = refresh();
    const prior = { ...yesterday.risk.day, date: '2025-09-29' };
    await trading.monitorTradingControl(source, { ...prior, flows: null });
    owner.now = now;
    const {
      snapshot,
      risk: { day },
    } = refresh();
    const flow = { kind: 'cash', beforeKrwE4: 10000000000n, amountKrwE4: 100000000n };
    day.flows = [flow];
    snapshot.exchange.data = '700';
    day.account.krwPerUsdHundredths = 70000n;
    source.snapshot = () => snapshot;
    await trading.monitorTradingControl(source, day);
    await trading.monitorTradingControl(
      source,
      { ...day, flows: null },
      {
        day: prior,
        snapshot: yesterday.snapshot,
      },
    );
    const read = () => trading.readTradingOwner(source.directory, source.scope);
    const before = read();
    assert.equal(before.journal.pendingDate, day.date);
    owner.refresh = () => {
      const check = refresh();
      const current = check.risk.day;
      current.flows = correction === 'rewritten flow' ? [] : [flow];
      if (correction === 'review') current.review = { stage: 30, userApproved: true };
      if (correction === 'wrong valuation') current.account.krwPerUsdHundredths = 80000n;
      check.risk.journal = simulateTradingRisk(source.scope, [prior, current]).journal;
      if (correction === 'wrong account') current.accountId = 'other';
      if (correction === 'wrong journal') check.risk.journal.entries.shift();
      return check;
    };
    const results = await run();
    assert.deepEqual(requests, []);
    const saved = read();
    if (correction === 'complete') {
      assert.deepEqual(
        results.map((row) => row.reason),
        ['risk_restricted', 'risk_restricted'],
      );
      assert.equal(saved.journal.pendingDate, null);
      assert.equal(saved.deferredRisk, undefined);
      const replay = simulateTradingRisk(source.scope, [], saved.journal);
      assert.deepEqual(
        replay.history.map((row) => row.currentStage),
        [0, 30, 0],
      );
      assert.equal(replay.stage, 30);
      assert.equal(replay.pnlKrwE4, -100000000n);
    } else {
      assert.equal(results[0].reason, 'risk_unconfirmed');
      assert.deepEqual(saved.journal, before.journal);
      assert.deepEqual(saved.deferredRisk, before.deferredRisk);
    }
  });
}

test('owner monitoring requires dated pending evidence and a fresh account reconciliation after restart', async (t) => {
  const { source, owner, open, requests } = await setup(t);
  const app = await open();
  const {
    snapshot,
    risk: { day },
  } = owner.refresh();
  await trading.monitorTradingControl(source, { ...day, flows: null });
  assert.equal(await app.send(await app.form('stop')), 303);
  const restarted = await open();
  const read = () => trading.readTradingOwner(source.directory, source.scope);
  assert.equal(read().journal.pendingDate, day.date);
  owner.now = () => '2025-10-01T13:45:00Z';
  const today = { ...owner.refresh().risk.day, date: '2025-10-01' };
  await trading.monitorTradingControl(source, today);
  assert.equal(read().journal.pendingDate, day.date);
  snapshot.exchange.data = '700';
  day.account.krwPerUsdHundredths = 70000n;
  for (const bad of [
    { day: today, snapshot },
    { day, snapshot: source.snapshot() },
    { day: { ...day, accountId: 'other' }, snapshot },
    { day, snapshot: { ...snapshot, cash: { ...snapshot.cash, accountId: 'other' } } },
    { day, snapshot: { ...snapshot, exchange: { ...snapshot.exchange, data: '800' } } },
    { day: { ...day, review: { stage: 30 } }, snapshot },
    { day: { ...day, flows: null }, snapshot },
  ]) {
    await assert.rejects(trading.monitorTradingControl(source, today, bad));
    assert.equal(read().journal.pendingDate, day.date);
  }
  const { monitorTradingNotifications } = await import(
    '../scripts/trading-notification-workflow.ts'
  );
  await assert.rejects(trading.monitorTradingControl(source, undefined, { day, snapshot }));
  await monitorTradingNotifications(source, today, { day, snapshot });
  assert.equal(read().journal.pendingDate, null);
  assert.deepEqual(
    read().journal.entries.map((e) => [e.date, e.equityKrwE4]),
    [
      [day.date, '7000000000'],
      [today.date, '10000000000'],
    ],
  );
  assert.equal(read().asOf, source.now());
  assert.deepEqual((await restarted.read()).reasons, ['emergency_stop', 'strategy_stop']);
  await assert.rejects(trading.monitorTradingControl(source, today, { day, snapshot }));
  assert.deepEqual(requests, []);
});

test('a pending prior day blocks dispatch and a mismatched current valuation stays pending', async (t) => {
  const { source, owner, requests, port } = await setup(t);
  const {
    snapshot,
    risk: { day },
  } = owner.refresh();
  await trading.monitorTradingControl(source, { ...day, account: null });
  const today = executionFixture(port, '2025-10-01T13:45:00Z', '2025-10-01');
  owner.now = today.owner.now;
  const check = today.owner.refresh();
  const result = await trading.runTradingOwner(source.directory, today.plan, check.snapshot, {
    ...today.owner,
    riskDay: check.risk.day,
    submit: () => assert.fail('unresolved risk dispatched an order'),
  });
  assert.deepEqual(result, [{ status: 'held', reason: 'risk_unconfirmed' }]);
  const read = () => trading.readTradingOwner(source.directory, source.scope);
  assert.deepEqual(read().sessions, []);
  assert.equal(read().journal.pendingDate, day.date);
  check.risk.day.account.krwPerUsdHundredths = 80000n;
  await trading.monitorTradingControl(source, check.risk.day, { day, snapshot });
  assert.equal(read().journal.pendingDate, today.plan.day.date);
  assert.deepEqual(
    read().journal.entries.map((entry) => entry.date),
    [day.date],
  );
  await trading.monitorTradingControl(source, today.owner.refresh().risk.day);
  assert.equal(read().journal.pendingDate, null);
  assert.deepEqual(requests, []);
});

test('an earlier same-day approval does not release a later pre-transfer stop on replay', async (t) => {
  const { source, owner, open } = await setup(t);
  const {
    snapshot,
    risk: { day },
  } = owner.refresh();
  source.snapshot = () => snapshot;
  const app = await open();
  snapshot.exchange.data = '700';
  day.account.krwPerUsdHundredths = 70000n;
  await trading.monitorTradingControl(source, day);
  assert.equal(await app.send({ ...(await app.form('approve_reset')), revalidated: 'yes' }), 303);
  assert.equal((await app.read()).stage, 0);
  day.flows = [{ kind: 'securities', beforeKrwE4: 4900000000n, amountKrwE4: 1000000000n }];
  snapshot.exchange.data = '900';
  day.account.krwPerUsdHundredths = 90000n;
  await trading.monitorTradingControl(source, day);
  const restarted = await open();
  const state = await restarted.read();
  assert.equal(state.stage, 30);
  assert.deepEqual(
    state.reviews.map((review) => review.result),
    ['reset'],
  );
  await trading.monitorTradingControl(source, day);
  assert.deepEqual(await restarted.read(), state);
});

test('monitoring uses the current and pending evidence supplied before the snapshot wait', async (t) => {
  const { source, owner, open } = await setup(t);
  const {
    snapshot,
    risk: { day },
  } = owner.refresh();
  await trading.monitorTradingControl(source, { ...day, flows: null });
  day.flows = [{ kind: 'cash', beforeKrwE4: 8000000000n, amountKrwE4: 100000000n }];
  owner.now = () => '2025-10-01T13:45:00Z';
  const current = source.snapshot();
  const today = { ...owner.refresh().risk.day, date: '2025-10-01' };
  today.flows = [{ kind: 'securities', beforeKrwE4: 7000000000n, amountKrwE4: 100000000n }];
  const waiting = Promise.withResolvers();
  source.snapshot = () => waiting.promise;
  const result = trading.monitorTradingControl(source, today, { day, snapshot });
  day.flows[0].beforeKrwE4 = 10000000000n;
  today.flows[0].beforeKrwE4 = 10000000000n;
  waiting.resolve(current);
  await result;
  const app = await open();
  assert.deepEqual((await app.read()).reasons, ['strategy_stop']);
  const { journal } = trading.readTradingOwner(source.directory, source.scope);
  assert.deepEqual(
    journal.entries.map((entry) => entry.flows[0].beforeKrwE4),
    ['8000000000', '7000000000'],
  );
});

test('a later FX stop survives a pending day, restart, expiry and rebound until reviewed', async (t) => {
  const { source, owner, open, requests } = await setup(t);
  const {
    snapshot,
    risk: { day },
  } = owner.refresh();
  await trading.monitorTradingControl(source, { ...day, flows: null });
  owner.now = () => '2025-10-01T13:45:00Z';
  const today = { ...owner.refresh().risk.day, date: '2025-10-01' };
  const current = source.snapshot();
  source.snapshot = () => current;
  current.exchange.data = '700';
  today.account.krwPerUsdHundredths = 70000n;
  await trading.monitorTradingControl(source, today);
  trading.expireTradingControlHistory(source, source.now());
  const app = await open();
  assert.deepEqual((await app.read()).reasons, ['risk_unconfirmed']);
  current.exchange.data = '1000';
  today.account.krwPerUsdHundredths = 100000n;
  await trading.monitorTradingControl(source, today);
  assert.deepEqual((await app.read()).reasons, ['risk_unconfirmed']);
  await trading.monitorTradingControl(source, today, { day, snapshot });
  const restarted = await open();
  assert.deepEqual((await restarted.read()).reasons, ['strategy_stop']);
  await trading.monitorTradingControl(source, today);
  const { journal } = trading.readTradingOwner(source.directory, source.scope);
  assert.deepEqual(
    simulateTradingRisk(source.scope, [], journal).history.map((row) => row.currentStage),
    [0, 30, 0],
  );
  assert.equal(
    await restarted.send({ ...(await restarted.form('approve_loss')), revalidated: 'yes' }),
    303,
  );
  assert.deepEqual((await restarted.read()).reasons, []);
  assert.deepEqual(requests, []);
});

test('bad corrections cannot discard later verified marks or skip intervening incomplete dates', async (t) => {
  const { source, owner, open, requests } = await setup(t);
  function observe(date, rate, flows) {
    owner.now = () => `${date}T13:45:00Z`;
    const {
      snapshot,
      risk: { day },
    } = owner.refresh();
    snapshot.exchange.data = String(rate);
    source.snapshot = () => snapshot;
    day.date = date;
    day.flows = flows;
    day.account.krwPerUsdHundredths = BigInt(rate * 100);
    return { day, snapshot };
  }
  const first = observe('2025-09-30', 1000, []);
  await trading.monitorTradingControl(source, { ...first.day, account: null });
  const cash = { kind: 'cash', beforeKrwE4: 10000000000n, amountKrwE4: 1000000000n };
  const second = observe('2025-10-01', 800, [cash]);
  await assert.rejects(
    trading.monitorTradingControl(source, second.day, {
      day: first.day,
      snapshot: second.snapshot,
    }),
  );
  const rebound = observe('2025-10-01', 1100, [cash]);
  await trading.monitorTradingControl(source, rebound.day);
  await trading.monitorTradingControl(source, rebound.day);
  const third = observe('2025-10-02', 1100, []);
  await trading.monitorTradingControl(source, { ...third.day, flows: null });
  const fourth = observe('2025-10-03', 1000, [
    { kind: 'securities', beforeKrwE4: 11000000000n, amountKrwE4: -1000000000n },
  ]);
  await trading.monitorTradingControl(source, fourth.day, first);
  const read = () => trading.readTradingOwner(source.directory, source.scope);
  assert.equal(read().journal.pendingDate, third.day.date);
  const app = await open();
  assert.deepEqual((await app.read()).reasons, ['strategy_stop', 'risk_unconfirmed']);
  await assert.rejects(trading.monitorTradingControl(source, fourth.day, first));
  await trading.monitorTradingControl(source, fourth.day, third);
  assert.equal(read().journal.pendingDate, null);
  assert.deepEqual((await app.read()).reasons, ['strategy_stop']);
  const replay = simulateTradingRisk(source.scope, [], read().journal);
  assert.deepEqual(
    replay.history.map((row) => [row.date, row.currentStage]),
    [
      ['2025-09-30', 0],
      ['2025-10-01', 30],
      ['2025-10-01', 0],
      ['2025-10-02', 0],
      ['2025-10-03', 0],
    ],
  );
  assert.equal(replay.pnlKrwE4, 0n);
  assert.deepEqual(requests, []);
});

test('invalid deferred transfers keep their date blocked and cannot rewrite a verified flow prefix', async (t) => {
  const { source, owner, open, requests } = await setup(t);
  const first = owner.refresh();
  await trading.monitorTradingControl(source, { ...first.risk.day, account: null });
  owner.now = () => '2025-10-01T13:45:00Z';
  const {
    snapshot,
    risk: { day },
  } = owner.refresh();
  day.date = '2025-10-01';
  const flow = { kind: 'cash', beforeKrwE4: 7000000000n, amountKrwE4: 100000000n };
  day.flows = [flow];
  await trading.monitorTradingControl(source, day);
  await trading.monitorTradingControl(source, {
    ...day,
    flows: [flow, { ...flow, amountKrwE4: -8000000000n }],
  });
  owner.now = () => '2025-10-02T13:45:00Z';
  const today = { ...owner.refresh().risk.day, date: '2025-10-02' };
  await trading.monitorTradingControl(source, today, {
    day: first.risk.day,
    snapshot: first.snapshot,
  });
  const read = () => trading.readTradingOwner(source.directory, source.scope);
  assert.equal(read().journal.pendingDate, day.date);
  await assert.rejects(
    trading.monitorTradingControl(source, today, {
      day: { ...day, flows: [{ ...flow, beforeKrwE4: 10000000000n }] },
      snapshot,
    }),
  );
  const app = await open();
  assert.deepEqual((await app.read()).reasons, ['risk_unconfirmed']);
  await trading.monitorTradingControl(source, today, { day, snapshot });
  assert.equal(read().journal.pendingDate, null);
  assert.deepEqual((await app.read()).reasons, ['strategy_stop']);
  assert.deepEqual(requests, []);
});

test('a failed snapshot cannot leave a hole between deferred risk dates', async (t) => {
  const { source, owner, open } = await setup(t);
  const first = owner.refresh();
  await trading.monitorTradingControl(source, { ...first.risk.day, flows: null });
  owner.now = () => '2025-10-01T13:45:00Z';
  const second = owner.refresh();
  second.risk.day.date = '2025-10-01';
  await assert.rejects(
    trading.monitorTradingControl(
      {
        ...source,
        snapshot: () => {
          throw new Error('snapshot failed');
        },
      },
      second.risk.day,
    ),
    /snapshot failed/,
  );
  owner.now = () => '2025-10-02T13:45:00Z';
  const today = { ...owner.refresh().risk.day, date: '2025-10-02' };
  await trading.monitorTradingControl(source, today, {
    day: first.risk.day,
    snapshot: first.snapshot,
  });
  const app = await open();
  assert.deepEqual((await app.read()).reasons, ['risk_unconfirmed']);
  await trading.monitorTradingControl(source, today, {
    day: second.risk.day,
    snapshot: second.snapshot,
  });
  assert.deepEqual((await app.read()).reasons, []);
});
