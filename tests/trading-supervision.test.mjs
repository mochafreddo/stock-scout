import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { startTradingConsole } from '../scripts/trading-console.ts';
import { monitorTradingNotifications } from '../scripts/trading-notification-workflow.ts';
import {
  initializeTradingOwner,
  readTradingOwner,
  runTradingOwner,
} from '../scripts/trading-order-owner.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import { executionFixture } from './trading-execution-fixture.mjs';
import { qualify, strategy, transition } from './trading-supervision-fixture.mjs';

function temporary(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'synthetic-supervision-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(t) {
  const orders = [];
  const inbox = { loseBuy: false };
  const receiver = createServer(async (req, res) => {
    const body = await json(req);
    if (req.url === '/notifications') return res.writeHead(202).end();
    assert.equal(req.url, '/api/v1/orders');
    orders.push(body);
    if (body.side === 'BUY' && inbox.rejectBuy)
      return res
        .writeHead(422)
        .end(JSON.stringify({ error: { code: 'idempotency-key-conflict' } }));
    if (body.side === 'BUY' && inbox.loseBuy) return res.destroy();
    res.end(JSON.stringify({ result: { orderId: body.side } }));
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => receiver[Symbol.asyncDispose]());
  const port = receiver.address().port;
  const { plan, owner } = executionFixture(port);
  const { scope } = plan;
  plan.strategy = strategy;
  scope.strategyVersion = strategy.version;
  const refresh = owner.refresh;
  owner.refresh = () => ({ ...refresh(), strategyVersion: strategy.version });
  const directory = temporary(t);
  initializeTradingOwner(directory, scope, simulateTradingRisk(scope, []).journal, {
    notifications: true,
    supervision: true,
  });
  return {
    directory,
    plan,
    owner,
    orders,
    inbox,
    port,
    state: () => readTradingOwner(directory, scope),
  };
}

test('a supervised owner refuses a direct job even if its caller grants authorization', async (t) => {
  const { directory, plan, owner, orders, state } = await setup(t);
  const result = await runTradingOwner(directory, plan, owner.refresh().snapshot, owner);
  assert.deepEqual(orders, []);
  assert.equal(result[0].reason, 'supervision');
  assert.equal(state().sessions.length, 0);
  assert.equal(state().asOf, owner.now());
});

async function consoleFixture(t) {
  const app = await setup(t);
  const { plan, owner, directory, port } = app;
  const { accountId, strategyVersion } = plan.scope;
  const recipient = 'synthetic-inbox';
  const refresh = owner.refresh;
  const control = {
    directory,
    scope: plan.scope,
    now: () => owner.now(),
    snapshot: () => refresh().snapshot,
    cancel: () => assert.fail('unexpected cancel'),
    notificationChannel: {
      port,
      recipient,
      approval: { port, recipient, mode: 'synthetic', kinds: ['daily', 'immediate'] },
    },
  };
  const forwardReport = { directory: temporary(t), retentionDays: 3 };
  const adjudicationDirectory = temporary(t);
  qualify(adjudicationDirectory, temporary(t), accountId);
  const supervision = {
    ...(await transition(control, forwardReport, plan.day.date)),
    buyCapUsdCents: '16008',
    sellListingIds: ['NYSE:E:US1234567890'],
  };
  await monitorTradingNotifications(control);
  const display = {
    accountId,
    accountLabel: '합성 계좌',
    strategyVersion,
    mode: 'paper',
    supervision: 'not_required',
    approvedStrategyVersion: null,
    restrictions: [],
  };
  const passphrase = randomBytes(20).toString('hex');
  async function open() {
    const server = await startTradingConsole({
      passphrase,
      approvedAccountId: accountId,
      readStatus: () => display,
      control,
      forwardReport,
      adjudicationDirectory,
      supervision,
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    let cookie;
    const request = (path, body) =>
      fetch(origin + path, {
        headers: { origin, ...(cookie && { cookie }) },
        redirect: 'manual',
        ...(body && { method: 'POST', body: new URLSearchParams(body) }),
      });
    async function login() {
      const response = await request('/session', { password: passphrase });
      assert.equal(response.status, 303);
      cookie = response.headers.get('set-cookie').split(';')[0];
    }
    async function decision(action) {
      const page = await (await request('/adjudication')).text();
      const revision = page.match(/name="revision" value="([^"]+)"/)[1];
      const response = await request('/adjudication', {
        revision,
        action,
        version: strategyVersion,
        reason: 'synthetic',
      });
      assert.equal(response.status, 303);
    }
    async function status() {
      const response = await request('/status');
      assert.equal(response.status, 200);
      return response.json();
    }
    async function fields() {
      const page = await (await request('/')).text();
      const nonce = page.match(/name="nonce" value="([^"]+)"/)[1];
      const { limited, control } = await status();
      return { nonce, revision: control.revision, target: limited.target };
    }
    const send = async (action) => request('/supervision', { ...(await fields()), action });
    const run = () => server.runSupervisedOrders(plan, owner);
    return { request, login, decision, status, fields, send, run, server };
  }
  return { ...app, ...(await open()), open, display, supervision, control };
}

test('adoption, synthetic transition and authenticated limited approval are separate decisions', async (t) => {
  const app = await consoleFixture(t);
  assert.equal((await app.request('/supervision', { action: 'activate' })).status, 401);
  await app.login();
  assert.equal((await app.send('activate')).status, 403);
  await app.decision('adopt');
  const stale = await app.fields();
  assert.equal((await app.send('start')).status, 409);
  app.supervision.evidence.investmentReport.manual = 'running';
  assert.equal((await app.send('activate')).status, 409);
  app.supervision.evidence.investmentReport.manual = 'stopped';
  app.supervision.buyCapUsdCents = '16009';
  assert.equal((await app.request('/supervision', { ...stale, action: 'activate' })).status, 409);
  assert.equal((await app.send('activate')).status, 303);
  const status = await app.status();
  assert.equal(status.liveOrders, false);
  assert.equal(status.limited.approved, true);
  assert.equal(status.limited.remainingUsdCents, '16009');
  assert.equal(status.supervision, 'disconnected');
  assert.equal(JSON.stringify(status).includes(app.plan.scope.accountId), false);
  assert.deepEqual(app.orders, []);
});

async function activated(t, configure = () => {}) {
  const app = await consoleFixture(t);
  configure(app);
  await app.login();
  await app.decision('adopt');
  assert.equal((await app.send('activate')).status, 303);
  return app;
}

async function connect(app) {
  const response = await app.send('start');
  app.stream = response;
  assert.equal(response.status, 200);
  return response;
}

test('a current authenticated stream enables a single synthetic slot and the mobile page reports fees and unconfirmed reservations', async (t) => {
  const app = await activated(t);
  const page = await (await app.request('/')).text();
  assert.match(page, /action="\/supervision"/);
  assert.match(page, /NYSE:E:US1234567890/);
  assert.match(page, /160\.08 USD/);
  assert.equal((await app.run())[0].reason, 'supervision');
  assert.deepEqual(app.orders, []);
  await connect(app);
  assert.equal((await app.status()).supervision, 'connected');
  assert.deepEqual(
    (await app.run()).map((row) => row.status),
    ['accepted', 'accepted'],
  );
  assert.deepEqual(
    app.orders.map(({ side, quantity, orderAmount }) => [side, quantity ?? orderAmount]),
    [
      ['SELL', '1.111111'],
      ['BUY', '160.00'],
    ],
  );
  assert.equal((await app.status()).limited.remainingUsdCents, '0');
  assert.equal((await app.status()).limited.reservedUsdCents, '16008');
  assert.equal(app.state().supervision.starts.length, 1);
  await app.run();
  assert.equal(app.orders.length, 2);
});

test('a caller-supplied boolean cannot substitute for an authenticated session', async (t) => {
  const app = await activated(t);
  const result = await runTradingOwner(app.directory, app.plan, app.owner.refresh().snapshot, {
    ...app.owner,
    supervision: () => true,
  });
  assert.deepEqual(app.orders, []);
  assert.equal(result[0].reason, 'supervision');
});

test('a failed authenticated emergency stop during refresh also ends supervision', async (t) => {
  const app = await activated(t);
  const stale = await app.fields();
  await connect(app);
  const refresh = app.owner.refresh;
  app.owner.refresh = async () => {
    const response = await app.request('/control', {
      action: 'stop',
      nonce: stale.nonce,
      revision: stale.revision,
    });
    assert.equal(response.status, 409);
    return refresh();
  };
  const result = await app.run();
  assert.deepEqual(app.orders, []);
  assert.equal(result[0].reason, 'dispatch_blocked');
  assert.equal(app.state().control.manual, false);
  assert.equal((await app.status()).supervision, 'disconnected');
});

test('a silent supervisor cannot authorize an order or revive an expired connection', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const app = await activated(t);
  await connect(app);
  t.mock.timers.tick(5000);
  assert.equal((await app.status()).supervision, 'disconnected');
  assert.equal((await app.run())[0].reason, 'supervision');
  assert.deepEqual(app.orders, []);
});

test('legacy job restart during refresh latches transition failure before the first dispatch', async (t) => {
  const app = await activated(t);
  await connect(app);
  const refresh = app.owner.refresh;
  app.owner.refresh = () => {
    app.supervision.evidence.candidateAlert.scheduled = 'running';
    return refresh();
  };
  await app.run();
  assert.deepEqual(app.orders, []);
  assert.ok(app.state().control.failures.includes('transition'));
  assert.equal(app.state().asOf, app.owner.now());
});

test('only this stream can refresh its lease, and it never extends the login', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const app = await activated(t);
  const response = await connect(app);
  const token = response.headers.get('content-security-policy').match(/'nonce-([0-9a-f]+)'/)[1];
  const renew = (pulse) => app.request('/supervision/pulse', { pulse });
  for (let i = 0; i < 224; i++) {
    t.mock.timers.tick(4000);
    assert.equal((await renew(token)).status, 204);
  }
  assert.equal((await renew('stale')).status, 403);
  await app.run().then((result) => assert.equal(result[0].status, 'accepted'));
  t.mock.timers.tick(4000);
  assert.equal((await renew(token)).status, 401);
  assert.equal((await app.request('/status')).status, 401);
});

test('expiry between dispatches blocks the buy and leaves the prior sell available for reconciliation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const app = await activated(t);
  await connect(app);
  const refresh = app.owner.refresh;
  app.owner.refresh = (listing) => {
    if (listing === 'NYSE:A') t.mock.timers.tick(900000);
    return refresh();
  };
  assert.equal((await app.run()).at(-1).reason, 'dispatch_blocked');
  assert.deepEqual(
    app.orders.map((row) => row.side),
    ['SELL'],
  );
  await monitorTradingNotifications(app.control);
  assert.equal(app.state().attempts[0].progress.reservedQuantity, '1.111111');
  await app.login();
  assert.equal((await app.status()).limited.remainingUsdCents, '16008');
});

test('closing the HTTP stream while blocked on refresh prevents the pending sell', async (t) => {
  const app = await activated(t);
  const response = await connect(app);
  const refresh = app.owner.refresh;
  app.owner.refresh = async () => {
    await response.body.cancel();
    for (let i = 0; i < 20 && (await app.status()).supervision === 'connected'; i++)
      await new Promise((resolve) => setImmediate(resolve));
    return refresh();
  };
  assert.equal((await app.run())[0].reason, 'dispatch_blocked');
  assert.deepEqual(app.orders, []);
  assert.equal((await app.status()).supervision, 'disconnected');
});

for (const [name, change] of [
  [
    'account identity despite unchanged alias',
    (app) => {
      app.display.accountId = 'another';
    },
  ],
  [
    'strategy version',
    (app) => {
      app.display.strategyVersion = 'other';
    },
  ],
  [
    'funds',
    (app) => {
      app.control.scope.initialKrw += 1n;
    },
  ],
  [
    'risk',
    (app) => {
      app.control.scope.annualVolatilityLimit = 0.1;
    },
  ],
  [
    'sell scope',
    (app) => {
      app.supervision.sellListingIds.push('NYSE:A');
    },
  ],
  [
    'cap increase',
    (app) => {
      app.supervision.buyCapUsdCents = '16009';
    },
  ],
  ['withdrawn strategy adoption', (app) => app.decision('discard')],
  ['login replacement', (app) => app.login()],
  ['logout', (app) => app.request('/logout', {})],
  [
    'control failure',
    (app) => {
      app.display.mode = 'unknown';
    },
  ],
]) {
  test(`${name} during refresh cannot inherit the active grant`, async (t) => {
    const app = await activated(t);
    await connect(app);
    const refresh = app.owner.refresh;
    app.owner.refresh = async () => {
      const check = refresh();
      await change(app);
      return check;
    };
    const result = await app.run();
    assert.equal(result[0].reason, 'dispatch_blocked');
    assert.deepEqual(app.orders, []);
  });
}

test('an explicit empty sell scope blocks even automatic lots', async (t) => {
  const app = await activated(t, (app) => {
    app.supervision.sellListingIds = [];
  });
  await connect(app);
  assert.equal((await app.run())[0].reason, 'dispatch_blocked');
  assert.deepEqual(app.orders, []);
});

test('one cent below principal plus charges holds the full buy without resizing or charging a non-send', async (t) => {
  const app = await activated(t, (app) => {
    app.supervision.buyCapUsdCents = '16007';
  });
  await connect(app);
  assert.equal((await app.run()).at(-1).reason, 'dispatch_blocked');
  assert.deepEqual(
    app.orders.map((row) => row.side),
    ['SELL'],
  );
  assert.equal((await app.status()).limited.remainingUsdCents, '16007');
});

test('lost buy response stays fully reserved after a new console, new day and explicit increase', async (t) => {
  const app = await activated(t);
  await connect(app);
  app.inbox.loseBuy = true;
  assert.equal((await app.run()).at(-1).status, 'acceptance_unknown');
  app.server.closeAllConnections();
  const next = await app.open();
  await next.login();
  assert.equal((await next.status()).supervision, 'disconnected');
  app.supervision.buyCapUsdCents = '18000';
  const changed = (await next.status()).limited;
  assert.equal(changed.approved, false);
  assert.equal(changed.remainingUsdCents, '0');
  assert.equal((await next.send('start')).status, 409);
  assert.equal((await next.send('activate')).status, 303);
  assert.equal((await next.status()).limited.remainingUsdCents, '1992');
  app.owner.now = () => '2025-10-01T13:45:00Z';
  const tomorrow = (await next.status()).limited;
  assert.equal(tomorrow.reservedUsdCents, '16008');
  assert.equal(tomorrow.remainingUsdCents, '1992');
  assert.equal((await next.run())[0].reason, 'outside_window');
  assert.equal(app.orders.length, 2);
});

test('a confirmed sale adds no capacity, and only the unused reserve of a terminal partial buy is released', async (t) => {
  const app = await activated(t);
  await connect(app);
  await app.run();
  const snapshot = app.control.snapshot();
  app.control.snapshot = () => snapshot;
  const [sell, buy] = snapshot.orders.data;
  sell.status = 'PARTIAL_FILLED';
  sell.execution = { filledQuantity: '1', filledAmount: '90', commission: '0.04', tax: '0.01' };
  snapshot.cash.data.USD = snapshot.usdPower.data[0].cashBuyingPower = '989.95';
  snapshot.holdings.data[0].items[0].quantity = '0.111111';
  snapshot.lots.data[0].disposed = '1';
  await monitorTradingNotifications(app.control);
  assert.equal((await app.status()).limited.remainingUsdCents, '0');
  assert.equal(app.state().attempts[0].progress.filledUsdCents, '9000');
  buy.status = 'PARTIAL_FILLED';
  buy.execution = { filledQuantity: '0.5', filledAmount: '50', commission: '0.03', tax: '0' };
  buy.buyHold = { remainingPrincipal: '110', fee: '0.05', deductedFromAvailable: false };
  snapshot.cash.data.USD = snapshot.usdPower.data[0].cashBuyingPower = '939.92';
  snapshot.holdings.data[0].items.push({
    symbol: 'A',
    currency: 'USD',
    quantity: '0.5',
    marketCountry: 'US',
    marketValue: { amount: '50' },
  });
  snapshot.lots.data.push({
    listingId: 'NYSE:A',
    lotId: 'BUY',
    origin: 'automatic',
    quantity: '0.5',
    disposed: '0',
  });
  await monitorTradingNotifications(app.control);
  const partial = (await app.status()).limited;
  assert.equal(partial.spentUsdCents, '5003');
  assert.equal(partial.reservedUsdCents, '11005');
  assert.equal(partial.remainingUsdCents, '0');
  snapshot.orders.data = [sell];
  await monitorTradingNotifications(app.control);
  assert.equal((await app.status()).limited.remainingUsdCents, '0');
  buy.status = 'CANCELED';
  delete buy.buyHold;
  snapshot.orderDetails = [
    { ...snapshot.orders, source: { endpoint: '/api/v1/orders/BUY' }, data: buy },
  ];
  await monitorTradingNotifications(app.control);
  const final = (await app.status()).limited;
  assert.equal(final.spentUsdCents, '5003');
  assert.equal(final.reservedUsdCents, '0');
  assert.equal(final.remainingUsdCents, '11005');
  assert.equal(app.orders.length, 2);
});

test('returning to earlier terms after another approval never revives an older console stream', async (t) => {
  const app = await activated(t);
  await connect(app);
  const other = await app.open();
  await other.login();
  for (const cap of ['17000', '16008']) {
    app.supervision.buyCapUsdCents = cap;
    assert.equal((await other.send('activate')).status, 303);
  }
  assert.equal((await app.status()).supervision, 'disconnected');
  assert.equal((await app.run())[0].reason, 'supervision');
  assert.deepEqual(app.orders, []);
});

test('a valid stop commits before the pending order and keeps the manual hold on restart', async (t) => {
  const app = await activated(t);
  await connect(app);
  const { nonce, revision } = await app.fields();
  const refresh = app.owner.refresh;
  app.owner.refresh = async () => {
    assert.equal((await app.request('/control', { action: 'stop', nonce, revision })).status, 303);
    return refresh();
  };
  assert.equal((await app.run())[0].reason, 'emergency_stop');
  const next = await app.open();
  await next.login();
  assert.ok((await next.status()).control.reasons.includes('emergency_stop'));
  assert.equal((await next.send('start')).status, 409);
  assert.deepEqual(app.orders, []);
});

test('an approval needs a current nonce, an unambiguous form, and a target ready for the slot', async (t) => {
  const app = await consoleFixture(t);
  await app.login();
  await app.decision('adopt');
  const valid = { ...(await app.fields()), action: 'activate' };
  const post = (value) => app.request('/supervision', value);
  assert.equal((await post({ ...valid, nonce: 'stale' })).status, 403);
  assert.equal((await post({ ...valid, buyCapUsdCents: '999999' })).status, 409);
  assert.equal((await post([...Object.entries(valid), ['action', 'start']])).status, 409);
  app.supervision.slot.mode = 'live';
  assert.equal((await post(valid)).status, 409);
  app.supervision.slot.mode = 'synthetic';
  app.supervision.buyCapUsdCents = '-1';
  assert.equal((await app.send('activate')).status, 409);
  assert.deepEqual(app.state().supervision.approvals, []);
});

test('confirmation of a rejected buy releases the whole attempt', async (t) => {
  const app = await activated(t);
  await connect(app);
  app.inbox.rejectBuy = true;
  assert.equal((await app.run()).at(-1).status, 'rejected');
  assert.equal((await app.status()).limited.remainingUsdCents, '16008');
  assert.equal(app.orders.length, 2);
});
