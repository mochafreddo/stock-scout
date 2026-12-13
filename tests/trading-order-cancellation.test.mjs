import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import * as trading from '../scripts/trading-order-owner.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import { executionFixture } from './trading-execution-fixture.mjs';
import { cancel } from './trading-order-cancellation-fixture.mjs';

const now = '2025-09-30T20:15:00Z';

async function setup(t, reply) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'synthetic-cancel-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = await json(request);
    requests.push({ method: request.method, path: request.url, body });
    if (request.url === '/cancel') return reply(response);
    response.end(JSON.stringify({ result: { orderId: body.side } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  const port = server.address().port;
  const { plan, owner } = executionFixture(port);
  const { scope } = plan;
  trading.initializeTradingOwner(directory, scope, simulateTradingRisk(scope, []).journal);
  const result = await trading.runTradingOwner(directory, plan, owner.refresh().snapshot, owner);
  assert.deepEqual(
    result.map((row) => row.orderId),
    ['SELL', 'BUY'],
  );
  owner.now = () => now;
  const snapshot = owner.refresh().snapshot;
  const read = () => trading.readTradingOwner(directory, scope);
  const reconcile = () => trading.reconcileTradingOwner(directory, scope, snapshot, now);
  return { directory, scope, port, requests, snapshot, read, reconcile };
}

function partialBuy(snapshot) {
  const buy = snapshot.orders.data[1];
  buy.status = 'PARTIAL_FILLED';
  buy.execution = { filledQuantity: '0.5', filledAmount: '50', commission: '0.03', tax: '0' };
  buy.buyHold = { remainingPrincipal: '110', fee: '0.05', deductedFromAvailable: true };
  snapshot.cash.data.USD = '849.97';
  snapshot.usdPower.data[0].cashBuyingPower = '739.92';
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
  return buy;
}

test('a cumulative buy fill moves principal and commission from reservation to holdings and cash exactly once', async (t) => {
  const { snapshot, reconcile, read } = await setup(t);
  const buy = partialBuy(snapshot);
  for (const deducted of [true, false]) {
    buy.buyHold.deductedFromAvailable = deducted;
    snapshot.usdPower.data[0].cashBuyingPower = deducted ? '739.92' : '849.97';
    assert.equal(reconcile().immediateNotification, null);
    const state = read();
    assert.deepEqual(state.attempts[1].progress, {
      status: 'PARTIAL_FILLED',
      filledQuantity: '0.5',
      filledUsdCents: '5000',
      feeUsdCents: '3',
      reservedUsdCents: '11005',
    });
    assert.deepEqual(state.balances.cash[1], {
      currency: 'USD',
      total: '849.97',
      available: '84997',
    });
    assert.deepEqual(state.balances.lots, snapshot.lots.data);
  }
});

function finish(snapshot, row, status) {
  snapshot.orders.data = snapshot.orders.data.filter((o) => o !== row);
  row.status = status;
  delete row.buyHold;
  delete row.cancellable;
  snapshot.orderDetails ??= [];
  snapshot.orderDetails.push({
    ...snapshot.orders,
    source: { endpoint: `/api/v1/orders/${row.orderId}` },
    data: row,
  });
}

test('partial and final sales deduct the exact disposed lot and keep only unfilled shares reserved', async (t) => {
  const { snapshot, read, reconcile } = await setup(t);
  const sale = snapshot.orders.data[0];
  sale.status = 'PARTIAL_FILLED';
  sale.execution = { filledQuantity: '1', filledAmount: '90', commission: '0.04', tax: '0.01' };
  snapshot.cash.data.USD = snapshot.usdPower.data[0].cashBuyingPower = '989.95';
  snapshot.holdings.data[0].items[0].quantity = '0.111111';
  snapshot.lots.data[0].disposed = '1';
  assert.equal(reconcile().immediateNotification, null);
  assert.equal(read().attempts[0].progress.reservedQuantity, '0.111111');
  sale.execution = {
    filledQuantity: '1.111111',
    filledAmount: '100',
    commission: '0.05',
    tax: '0.01',
  };
  snapshot.cash.data.USD = snapshot.usdPower.data[0].cashBuyingPower = '999.94';
  snapshot.holdings.data[0].items = [];
  finish(snapshot, sale, 'FILLED');
  assert.equal(reconcile().immediateNotification, 'reconciliation_required');
  assert.equal(read().attempts[0].progress.reservedQuantity, '0.111111');
  snapshot.lots.data[0].disposed = '1.111111';
  assert.equal(reconcile().immediateNotification, null);
  assert.equal(read().attempts[0].progress.reservedQuantity, '0');
  snapshot.orderDetails = [];
  assert.equal(reconcile().immediateNotification, null);
  assert.equal(read().balances.cash[1].total, '999.94');
});

test('a closed list or ambiguous detail cannot free a buy, a final cumulative cancellation can', async (t) => {
  const { snapshot, read, reconcile } = await setup(t);
  const buy = partialBuy(snapshot);
  assert.equal(reconcile().immediateNotification, null);
  finish(snapshot, buy, 'CANCELED');
  snapshot.usdPower.data[0].cashBuyingPower = '849.97';
  const [detail] = snapshot.orderDetails;
  for (const change of [
    (d) => {
      d.data.cancellable = true;
    },
    (d) => {
      d.source = { endpoint: '/api/v1/orders', status: 'CLOSED' };
    },
    (d) => {
      d.data.status = 'CANCEL_REJECTED';
    },
    (d) => {
      d.data.status = 'FILLED';
    },
    (d) => {
      d.data.status = 'REJECTED';
    },
    (d) => {
      d.accountId = 'other';
    },
    (d) => {
      d.asOf = '2025-09-30T20:14:59Z';
    },
    (d) => {
      d.data.orderId = 'similar';
    },
    (d) => {
      d.data.execution.filledAmount = null;
    },
    (d) => {
      d.data.execution.commission = null;
    },
    (d) => {
      d.data.execution.filledQuantity = '0.5000001';
    },
    (d) => {
      d.data.execution.filledQuantity = '0.4';
    },
    (d) => {
      d.data.execution.filledAmount = '49';
    },
    (d) => {
      d.data.buyHold = { remainingPrincipal: '110', fee: '0.05', deductedFromAvailable: false };
    },
  ]) {
    const candidate = structuredClone(detail);
    change(candidate);
    snapshot.orderDetails = [candidate];
    assert.equal(reconcile().immediateNotification, 'reconciliation_required', String(change));
    assert.equal(read().attempts[1].progress.reservedUsdCents, '11005');
  }
  snapshot.orderDetails = [detail];
  assert.equal(reconcile().immediateNotification, null);
  assert.equal(read().attempts[1].progress.reservedUsdCents, '0');
  snapshot.orderDetails = [];
  assert.equal(reconcile().immediateNotification, null);
  snapshot.orders.data.push({
    ...buy,
    status: 'PENDING',
    execution: { filledQuantity: '0' },
    buyHold: { fee: '0.08', deductedFromAvailable: false },
  });
  assert.equal(reconcile().immediateNotification, 'reconciliation_required');
  assert.equal(read().attempts[1].progress.status, 'CANCELED');
});

test('an after-hours stop cancels only the outstanding principal once, and a racing fill survives acknowledgement', async (t) => {
  const fixture = await setup(t, (response) => {
    const { snapshot } = fixture;
    const buy = snapshot.orders.data[1];
    buy.execution = { filledQuantity: '0.75', filledAmount: '75', commission: '0.04', tax: '0' };
    snapshot.lots.data[1].quantity = snapshot.holdings.data[0].items[1].quantity = '0.75';
    snapshot.cash.data.USD = snapshot.usdPower.data[0].cashBuyingPower = '824.96';
    finish(snapshot, buy, 'CANCELED');
    response.end(JSON.stringify({ status: 'accepted', orderId: 'BUY' }));
  });
  const { snapshot, read, reconcile, requests } = fixture;
  partialBuy(snapshot).cancellable = true;
  await cancel(fixture, 'buy_stop');
  assert.deepEqual(requests.slice(2), [
    {
      method: 'POST',
      path: '/cancel',
      body: { accountId: 'synthetic-account', orderId: 'BUY', remainingPrincipal: '110' },
    },
  ]);
  assert.equal(read().attempts[1].cancellation.status, 'accepted');
  assert.equal(read().attempts[1].progress.reservedUsdCents, '11005');
  assert.equal(reconcile().immediateNotification, null);
  assert.deepEqual(read().attempts[1].progress, {
    status: 'CANCELED',
    filledQuantity: '0.75',
    filledUsdCents: '7500',
    feeUsdCents: '4',
    reservedUsdCents: '0',
  });
  assert.equal(read().balances.cash[1].total, '824.96');
  await cancel(fixture, 'emergency_stop');
  assert.equal(requests.length, 3);
});

test('missing or contradictory authority never dispatches a cancellation', async (t) => {
  const fixture = await setup(t, (response) => response.destroy());
  const { snapshot, requests, read } = fixture;
  const buy = snapshot.orders.data[1];
  buy.cancellable = true;
  buy.buyHold.remainingPrincipal = '160';
  for (const reason of [null, 'open', 'unavailable', 'reduce_only']) await cancel(fixture, reason);
  for (const change of [
    (_, b) => {
      delete b.cancellable;
    },
    (_, b) => {
      b.cancellable = false;
    },
    (_, b) => {
      b.cancellable = 'true';
    },
    (_, b) => {
      delete b.buyHold.remainingPrincipal;
    },
    (_, b) => {
      b.buyHold.remainingPrincipal = '0';
    },
    (_, b) => {
      b.buyHold.remainingPrincipal = '160.01';
    },
    (_, b) => {
      b.status = 'PENDING_CANCEL';
    },
    (_, b) => {
      b.orderId = 'manual';
    },
    (_, b) => {
      b.side = 'SELL';
    },
    (_, b) => {
      b.symbol = 'E';
    },
    (s, b) => {
      s.orders.data.push({ ...b });
    },
    (s) => {
      s.orders.status = 'partial';
    },
    (s) => {
      s.orders.asOf = '2025-09-30T20:14:59Z';
    },
    (s) => {
      s.orders.accountId = 'another';
    },
    (s) => {
      s.source = 'live';
    },
    (s) => {
      s.orders.data.shift();
    },
    (_, b) => {
      b.orderType = 'LIMIT';
    },
    (_, b) => {
      b.clientOrderId = 'unrelated';
    },
  ]) {
    const copy = structuredClone(snapshot);
    change(copy, copy.orders.data[1]);
    await cancel({ ...fixture, snapshot: copy }, 'emergency_stop');
    assert.equal(requests.length, 2, String(change));
    assert.equal(read().attempts[1].cancellation, undefined);
  }
});

function worker({ directory, scope, snapshot, port }) {
  const child = fork(new URL('./trading-order-cancellation-fixture.mjs', import.meta.url), [], {
    env: {},
    serialization: 'advanced',
    timeout: 10000,
  });
  let result;
  child.once('message', (value) => {
    result = value;
  });
  const done = once(child, 'close').then(
    ([code, signal]) => signal ?? (code === 0 ? result : 'failed'),
  );
  child.send({ directory, scope, snapshot, port });
  return { child, done };
}

for (const outcome of ['rejected', 'lost', 'wrong_order']) {
  test(`a strategy stop with ${outcome} cancellation keeps the reservation across process restart`, async (t) => {
    const fixture = await setup(t, (response) => {
      if (outcome === 'lost') response.destroy();
      else
        response.end(
          JSON.stringify(
            outcome === 'rejected'
              ? { orderId: 'BUY', status: 'rejected' }
              : { orderId: 'other', status: 'accepted' },
          ),
        );
    });
    const { read, snapshot, requests, reconcile } = fixture;
    partialBuy(snapshot).cancellable = true;
    await cancel(fixture, 'strategy_stop');
    assert.equal(await worker(fixture).done, 'done');
    assert.equal(requests.length, 3);
    assert.equal(read().attempts[1].progress.reservedUsdCents, '11005');
    assert.equal(
      read().attempts[1].cancellation.status,
      outcome === 'rejected' ? 'rejected' : 'unknown',
    );
    const buy = snapshot.orders.data[1];
    buy.execution = { filledQuantity: '1.6', filledAmount: '160', commission: '0.08', tax: '0' };
    snapshot.lots.data[1].quantity = snapshot.holdings.data[0].items[1].quantity = '1.6';
    snapshot.cash.data.USD = '739.92';
    finish(snapshot, buy, 'FILLED');
    assert.equal(reconcile().immediateNotification, null);
    assert.equal(read().attempts[1].progress.reservedUsdCents, '0');
    assert.equal(read().attempts[1].progress.filledUsdCents, '16000');
  });
}

test('a competing process and a restart after killing the sender cannot repeat a pending cancellation', async (t) => {
  const waiting = Promise.withResolvers();
  const fixture = await setup(t, (response) => waiting.resolve(response));
  const { read, snapshot, requests } = fixture;
  const buy = snapshot.orders.data[1];
  buy.buyHold.remainingPrincipal = '160';
  buy.cancellable = true;
  const sender = worker(fixture);
  const response = await Promise.race([
    waiting.promise,
    sender.done.then((result) => {
      throw new Error(`No cancellation received: ${result}`);
    }),
  ]);
  try {
    assert.equal(await worker(fixture).done, 'busy');
  } finally {
    sender.child.kill('SIGKILL');
    assert.equal(await sender.done, 'SIGKILL');
    response.destroy();
  }
  assert.equal(await worker(fixture).done, 'done');
  assert.equal(read().attempts[1].cancellation.status, 'unknown');
  assert.equal(read().attempts[1].progress.reservedUsdCents, '16008');
  assert.equal(requests.length, 3);
});

test('failure to save an attempt prevents dispatch and losing the receipt commit never permits retry', async (t) => {
  const fixture = await setup(t, (response) =>
    response.end(JSON.stringify({ orderId: 'BUY', status: 'accepted' })),
  );
  const { read, snapshot, requests } = fixture;
  partialBuy(snapshot).cancellable = true;
  const write = StatementSync.prototype.run;
  for (const failOn of ['unknown', 'accepted']) {
    const fault = t.mock.method(StatementSync.prototype, 'run', function (...args) {
      if (JSON.parse(args[0]).attempts[1].cancellation?.status === failOn)
        throw new Error('write_failed');
      return write.apply(this, args);
    });
    await assert.rejects(cancel(fixture, 'emergency_stop'), /write_failed/);
    fault.mock.restore();
    if (failOn === 'unknown') {
      assert.equal(requests.length, 2);
      assert.equal(read().attempts[1].cancellation, undefined);
    }
  }
  await cancel(fixture, 'emergency_stop');
  assert.equal(requests.length, 3);
  assert.equal(read().attempts[1].cancellation.status, 'unknown');
});

test('an unrelated manual order, a sale and an unconfirmed buy receipt never grant cancellation rights', async (t) => {
  const fixture = await setup(t, (response) => response.destroy());
  const { snapshot, scope, requests } = fixture;
  const directory = realpathSync(mkdtempSync(join(fixture.directory, 'unconfirmed-')));
  trading.initializeTradingOwner(directory, scope, simulateTradingRisk(scope, []).journal);
  const { owner, plan } = executionFixture(fixture.port);
  const submit = owner.submit;
  owner.submit = async (order) => {
    const receipt = await submit(order);
    return order.side === 'BUY' ? { status: 'acceptance_unknown' } : receipt;
  };
  const result = await trading.runTradingOwner(directory, plan, owner.refresh().snapshot, owner);
  assert.equal(result[1].status, 'acceptance_unknown');
  const [sale, buy] = snapshot.orders.data;
  sale.cancellable = buy.cancellable = true;
  buy.buyHold.remainingPrincipal = '160';
  snapshot.orders.data.push({ ...buy, orderId: 'manual' });
  await cancel({ ...fixture, directory }, 'emergency_stop');
  assert.equal(
    trading.readTradingOwner(directory, scope).immediateNotification,
    'broker_confirmation_required',
  );
  assert.equal(requests.length, 4);
});

test('terminal detail must still identify a unique listing even for an unfilled order with no position', async (t) => {
  const { snapshot, reconcile, read } = await setup(t);
  const buy = snapshot.orders.data[1];
  buy.execution = { filledQuantity: '0', filledAmount: '0', commission: '0', tax: '0' };
  finish(snapshot, buy, 'REJECTED');
  snapshot.stocks.data.push({ ...snapshot.stocks.data[0], market: 'NASDAQ' });
  assert.equal(reconcile().immediateNotification, 'reconciliation_required');
  snapshot.stocks.data.pop();
  assert.equal(reconcile().immediateNotification, null);
  assert.equal(read().attempts[1].progress.reservedUsdCents, '0');
});
