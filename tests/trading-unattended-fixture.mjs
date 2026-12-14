import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { startTradingConsole } from '../scripts/trading-console.ts';
import { monitorTradingNotifications } from '../scripts/trading-notification-workflow.ts';
import { initializeTradingOwner, readTradingOwner } from '../scripts/trading-order-owner.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import { executionFixture } from './trading-execution-fixture.mjs';
import { qualify, strategy, transition } from './trading-supervision-fixture.mjs';

export const dates = [
  2, 3, 4, 5, 8, 9, 10, 11, 12, 15, 16, 17, 18, 19, 22, 23, 24, 25, 26, 29, 30,
].map((day) => `2025-09-${String(day).padStart(2, '0')}`);

export async function rehearsal(t, cap = '30000') {
  const orders = [];
  const alerts = [];
  const receiver = createServer(async (req, res) => {
    const body = await json(req);
    if (req.url === '/notifications') {
      alerts.push(body);
      return res.writeHead(202).end();
    }
    assert.equal(req.url, '/api/v1/orders');
    orders.push(body);
    res.end(JSON.stringify({ result: { orderId: String(orders.length) } }));
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => receiver[Symbol.asyncDispose]());
  const port = receiver.address().port;
  function temporary() {
    const path = realpathSync(mkdtempSync(join(tmpdir(), 'synthetic-unattended-')));
    t.after(() => rmSync(path, { recursive: true, force: true }));
    return path;
  }
  const scope = { ...executionFixture(port).plan.scope, strategyVersion: strategy.version };
  const { accountId, strategyVersion } = scope;
  const recipient = 'synthetic-inbox';
  const directory = temporary();
  initializeTradingOwner(directory, scope, simulateTradingRisk(scope, []).journal, {
    notifications: true,
    supervision: true,
  });
  const forwardReport = { directory: temporary(), retentionDays: 60 };
  const adjudicationDirectory = temporary();
  qualify(adjudicationDirectory, temporary(), accountId);
  let active;
  const control = {
    directory,
    scope,
    now: () => active.owner.now(),
    snapshot: () => active.owner.refresh().snapshot,
    cancel: () => assert.fail('unexpected cancel'),
    notificationChannel: {
      port,
      recipient,
      approval: { port, recipient, mode: 'synthetic', kinds: ['daily', 'immediate'] },
    },
  };
  const supervision = {
    ...(await transition(control, forwardReport, dates[0])),
    buyCapUsdCents: cap,
    sellListingIds: ['NYSE:E:US1234567890'],
  };
  function day(index, date = dates[index]) {
    const { plan, owner } = executionFixture(port, `${date}T13:45:00Z`, date, index < 19);
    plan.strategy = strategy;
    plan.scope.strategyVersion = strategyVersion;
    const refresh = owner.refresh;
    const { journal } = readTradingOwner(directory, scope);
    const prior = { ...journal, entries: journal.entries.filter((entry) => entry.date < date) };
    owner.refresh = () => {
      const check = refresh();
      check.risk.journal = simulateTradingRisk(scope, [check.risk.day], prior).journal;
      return { ...check, strategyVersion };
    };
    active = { plan, owner };
    Object.assign(supervision.slot, {
      date,
      opensAt: `${date}T13:45:00Z`,
      closesAt: `${date}T13:50:00Z`,
    });
    supervision.evidence.observedAt = `${date}T13:44:04Z`;
    supervision.evidence.runtime.observedAt = supervision.evidence.observedAt;
    return active;
  }
  day(0);
  await monitorTradingNotifications(control);
  const display = {
    accountId,
    accountLabel: '합성',
    strategyVersion,
    mode: 'paper',
    supervision: 'not_required',
    approvedStrategyVersion: null,
    restrictions: [],
  };
  const passphrase = randomBytes(24).toString('hex');
  async function open() {
    const server = await startTradingConsole({
      control,
      supervision,
      passphrase,
      forwardReport,
      adjudicationDirectory,
      approvedAccountId: accountId,
      readStatus: () => display,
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
      const res = await request('/session', { password: passphrase });
      assert.equal(res.status, 303);
      cookie = res.headers.get('set-cookie').split(';')[0];
    }
    const status = async () => (await request('/status')).json();
    async function fields() {
      const page = await (await request('/')).text();
      return Object.fromEntries(
        [...page.matchAll(/name="(nonce|revision|target)" value="([^"]+)"/g)].map((m) => [
          m[1],
          m[2],
        ]),
      );
    }
    async function send(path, action) {
      const { nonce, revision } = await fields();
      const state = await status();
      const target =
        path === '/control'
          ? {}
          : { target: (path === '/supervision' ? state.limited : state.unattended).target };
      return request(path, { nonce, revision, action, ...target });
    }
    return { request, login, status, fields, send, server };
  }
  const client = await open();
  await client.login();
  const page = await (await client.request('/adjudication')).text();
  const revision = page.match(/name="revision" value="([^"]+)"/)[1];
  assert.equal(
    (
      await client.request('/adjudication', {
        revision,
        action: 'adopt',
        version: strategyVersion,
        reason: 'synthetic',
      })
    ).status,
    303,
  );
  assert.equal((await client.send('/supervision', 'activate')).status, 303);
  async function supervise(index, monitor = true) {
    const { plan, owner } = day(index);
    const response = await client.send('/supervision', 'start');
    assert.equal(response.status, 200);
    try {
      return await client.server.runSupervisedOrders(
        plan,
        owner,
        monitor ? owner.refresh().risk.day : undefined,
      );
    } finally {
      await response.body.cancel();
    }
  }
  return { ...client, open, day, supervise, control, display, orders, alerts, supervision };
}

export async function history(t, cap) {
  const app = await rehearsal(t, cap);
  for (let i = 0; i < 20; i++) await app.supervise(i);
  const snapshot = app.control.snapshot();
  const [sell, buy] = snapshot.orders.data;
  app.control.snapshot = () => {
    for (const obs of Object.values(snapshot))
      if (typeof obs === 'object' && !Array.isArray(obs)) obs.asOf = app.control.now();
    for (const row of snapshot.orderDetails ?? []) row.asOf = app.control.now();
    return snapshot;
  };
  async function fill(side) {
    const order = side === 'BUY' ? buy : sell;
    order.status = 'CANCELED';
    delete order.buyHold;
    if (side === 'SELL') {
      order.execution = { filledQuantity: '1', filledAmount: '90', commission: '0', tax: '0' };
      snapshot.holdings.data[0].items[0].quantity = '0.111111';
      snapshot.holdings.data[0].items[0].marketValue.amount = '10';
      snapshot.lots.data[0].disposed = '1';
    } else {
      order.execution = { filledQuantity: '0.5', filledAmount: '50', commission: '0', tax: '0' };
      snapshot.holdings.data[0].items.push({
        symbol: 'A',
        currency: 'USD',
        quantity: '0.5',
        marketCountry: 'US',
        marketValue: { amount: '50' },
      });
      snapshot.lots.data.push({
        listingId: 'NYSE:A',
        lotId: order.orderId,
        origin: 'automatic',
        quantity: '0.5',
        disposed: '0',
      });
    }
    snapshot.cash.data.USD = snapshot.usdPower.data[0].cashBuyingPower = String(
      900 + (sell.status === 'CANCELED' ? 90 : 0) - (buy.status === 'CANCELED' ? 50 : 0),
    );
    snapshot.orders.data = snapshot.orders.data.filter((row) => row !== order);
    snapshot.orderDetails ??= [];
    snapshot.orderDetails.push({
      ...snapshot.orders,
      source: { endpoint: `/api/v1/orders/${order.orderId}` },
      data: order,
    });
    await monitorTradingNotifications(app.control);
    assert.equal((await app.status()).control.reconciledAt, app.control.now());
  }
  return { ...app, fill, snapshot };
}

export async function prove(app) {
  const { control, supervision } = app;
  const { binding } = (await app.status()).limited;
  const stopAt = control.now();
  assert.equal((await app.send('/control', 'stop')).status, 303);
  const resumeAt = `${dates[19]}T13:45:03Z`;
  control.now = () => resumeAt;
  assert.equal((await app.send('/control', 'resume')).status, 303);
  assert.deepEqual(
    app.alerts.slice(-2),
    Array(2).fill({ recipient: 'synthetic-inbox', text: '긴급 확인이 필요합니다.' }),
  );
  control.now = () => `${dates[19]}T13:45:06Z`;
  supervision.unattended = {
    mode: 'synthetic',
    binding,
    fault: 'passed',
    restart: 'passed',
    dedup: 'passed',
    phone: { stopAt, resumeAt },
    receipt: { recipient: 'synthetic-inbox', confirmedAt: `${dates[19]}T13:45:04Z` },
    blockers: [],
    checkedAt: `${dates[19]}T13:45:05Z`,
  };
  return supervision.unattended;
}

export async function ready(t, cap = '30000') {
  const app = await history(t, cap);
  await app.fill('BUY');
  await app.fill('SELL');
  const proof = await prove(app);
  function next() {
    const { owner, plan } = app.day(20);
    const refresh = owner.refresh;
    const snapshot = app.snapshot;
    const prior = readTradingOwner(app.control.directory, plan.scope).journal;
    owner.refresh = () => {
      const check = refresh();
      const pending = check.snapshot.orders;
      for (const order of pending.data) if (order.side === 'BUY') order.buyHold.fee = '0.06';
      check.snapshot = structuredClone(snapshot);
      delete check.snapshot.orderDetails;
      for (const obs of Object.values(check.snapshot))
        if (typeof obs === 'object') obs.asOf = check.asOf;
      check.snapshot.orders = pending;
      const risk = check.risk.day;
      Object.assign(risk.account, {
        cashUsdCents: 94000n,
        availableUsdCents: 94000n,
        holdings: [
          { listingId: 'NYSE:A', currency: 'USD', value: 5000n },
          { listingId: 'NYSE:E:US1234567890', currency: 'USD', value: 1000n },
        ],
      });
      check.risk.journal = simulateTradingRisk(plan.scope, [risk], prior).journal;
      return check;
    };
    app.control.now = () => owner.now();
    app.control.snapshot = () => owner.refresh().snapshot;
    return { owner, plan };
  }
  return { ...app, next, proof };
}
