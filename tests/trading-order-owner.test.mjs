import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync, truncateSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  initializeTradingOwner,
  readTradingOwner,
  reconcileTradingOwner,
  runTradingOwner,
} from '../scripts/trading-order-owner.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import { executionFixture } from './trading-execution-fixture.mjs';
import { pairContenders, waitForContenders } from './trading-sqlite-contention.mjs';

async function setup(t, reply) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'synthetic-owner-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests = [];
  const server = createServer(async (request, response) => {
    requests.push(JSON.parse(await text(request)));
    if (reply) reply(response, requests);
    else response.end(JSON.stringify({ result: { orderId: `mock-${requests.length}` } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  const port = server.address().port;
  const { plan, owner } = executionFixture(port);
  const { scope } = plan;
  initializeTradingOwner(directory, scope, simulateTradingRisk(scope, []).journal);
  const run = () => runTradingOwner(directory, plan, owner.refresh().snapshot, owner);
  const read = () => readTradingOwner(directory, scope);
  return { directory, port, requests, plan, owner, run, read };
}

test('a second invocation sees the durable session, allocations and receipts without another POST', async (t) => {
  const { run, read, requests } = await setup(t);
  assert.deepEqual(
    (await run()).map((row) => row.status),
    ['accepted', 'accepted'],
  );
  assert.equal((await run())[0].reason, 'session_claimed');
  assert.deepEqual(
    requests.map((row) => row.side),
    ['SELL', 'BUY'],
  );
  const { attempts } = read();
  assert.deepEqual(
    attempts.map((row) => row.receipt.orderId),
    ['mock-1', 'mock-2'],
  );
  assert.deepEqual(
    attempts.map((row) => row.order.clientOrderId),
    requests.map((row) => row.clientOrderId),
  );
  assert.equal(attempts[0].order.quantity, '1.111111');
  assert.equal(attempts[1].order.orderAmount, '160.00');
  assert.equal(attempts[1].feeUsdCents, '8');
  assert.equal(attempts[1].signalDate, '2025-09-29');
});

function start({ directory, port }, mode = 'normal') {
  const worker = fileURLToPath(new URL('./trading-order-owner-worker.mjs', import.meta.url));
  const child = spawn(process.execPath, [worker, directory, String(port), mode], {
    env: {},
    stdio: mode === 'contend' ? ['ignore', 'pipe', 'pipe', 'pipe'] : 'pipe',
    timeout: 10000,
  });
  const stdout = text(child.stdout);
  const stderr = text(child.stderr);
  const done = once(child, 'close').then(async ([code, signal]) => {
    if (signal) return signal;
    assert.equal(code, 0, await stderr);
    return JSON.parse(await stdout);
  });
  return { child, done };
}

test('simultaneous account opens retain one owner across commits and dispatch each order once', async (t) => {
  const fixture = await setup(t);
  const pair = pairContenders(t);
  const results = await waitForContenders(
    Array.from({ length: 2 }, () => {
      const { child, done } = start(fixture, 'contend');
      pair(child);
      return { child, done };
    }),
  );
  const [busy, winner] = results.sort((a, b) => a.length - b.length);
  assert.deepEqual(busy, [{ status: 'held', reason: 'owner_busy' }]);
  assert.deepEqual(
    winner.map((row) => row.status),
    ['accepted', 'accepted'],
  );
  assert.deepEqual(
    fixture.requests.map((row) => row.side),
    ['SELL', 'BUY'],
  );
  const { sessions, attempts } = fixture.read();
  assert.equal(sessions.length, 1);
  assert.deepEqual(
    attempts.map((row) => row.receipt.orderId),
    ['mock-1', 'mock-2'],
  );
  assert.deepEqual(
    attempts.map((row) => row.order.clientOrderId),
    fixture.requests.map((row) => row.clientOrderId),
  );
});

test('a competing process cannot dispatch while the first owns the account', async (t) => {
  const waiting = Promise.withResolvers();
  const fixture = await setup(t, (response, requests) => {
    if (requests.length === 1) waiting.resolve(response);
    else response.end(JSON.stringify({ result: { orderId: 'second' } }));
  });
  const first = start(fixture);
  const response = await Promise.race([
    waiting.promise,
    first.done.then(() => {
      throw new Error('runner exited before POST');
    }),
  ]);
  try {
    assert.equal((await start(fixture).done)[0].reason, 'owner_busy');
    assert.equal(fixture.requests.length, 1);
  } finally {
    response.end(JSON.stringify({ result: { orderId: 'first' } }));
    assert.equal((await first.done)[0].status, 'accepted');
  }
  assert.deepEqual(
    fixture.requests.map((row) => row.side),
    ['SELL', 'BUY'],
  );
});

for (const mode of ['before', 'after', 'lost']) {
  test(`POST interruption (${mode}) retains its reservation and requires broker confirmation after 11 minutes`, async (t) => {
    const fixture = await setup(t, (response) => {
      if (mode === 'after') runner.child.kill('SIGKILL');
      response.destroy();
    });
    const runner = start(fixture, mode);
    const result = await runner.done;
    if (mode === 'lost') assert.equal(result[0].status, 'acceptance_unknown');
    else assert.equal(result, 'SIGKILL');
    for (const time of ['late', 'normal']) {
      assert.equal((await start(fixture, time).done)[0].reason, 'broker_confirmation_required');
    }
    const state = fixture.read();
    assert.equal(state.immediateNotification, 'broker_confirmation_required');
    assert.equal(state.attempts.length, 1);
    assert.equal(state.attempts[0].receipt.status, 'acceptance_unknown');
    assert.equal(state.attempts[0].order.quantity, '1.111111');
    assert.equal(fixture.requests.length, mode === 'before' ? 0 : 1);
  });
}

test('restart checks complete fresh balances and exact pending receipts even outside the placement window', async (t) => {
  const { run, owner, read, requests } = await setup(t);
  await run();
  owner.now = () => '2025-09-30T13:56:00Z';
  const refresh = owner.refresh;
  for (const change of [
    (s) => {
      s.orders.data = [];
    },
    (s) => {
      s.orders.data[1].orderId = 'similar';
    },
    (s) => {
      s.orders.data[1].orderAmount = '159.99';
    },
    (s) => {
      s.orders.data[1].buyHold.fee = '0.07';
    },
    (s) => {
      s.orders.data[0].quantity = '1';
    },
    (s) => {
      s.orders.data[0].status = 'PARTIAL_FILLED';
      s.orders.data[0].execution.filledQuantity = '1';
    },
    (s) => {
      s.orders.data[1].execution.filledAmount = '1';
    },
    (s) => {
      s.stocks.data[0].market = 'NASDAQ';
    },
    (s) => {
      s.cash.data.USD = '899';
    },
    (s) => {
      s.krwPower.data[0].cashBuyingPower = '1';
    },
    (s) => {
      s.usdPower.data[0].cashBuyingPower = '899';
    },
    (s) => {
      s.holdings.data[0].items[0].quantity = '1';
    },
    (s) => {
      s.lots.data[0].origin = 'manual';
    },
    (s) => {
      s.orders.accountId = 'another';
    },
    (s) => {
      s.cash.asOf = '2025-09-30T13:45:00Z';
    },
    (s) => {
      s.orders.page = { hasNext: true };
    },
    (s) => {
      s.source = 'live';
    },
  ]) {
    owner.refresh = () => {
      const check = refresh();
      change(check.snapshot);
      return check;
    };
    assert.equal((await run())[0].reason, 'reconciliation_required', String(change));
    assert.equal(read().immediateNotification, 'reconciliation_required');
    assert.equal(read().attempts.length, 2);
  }
  owner.refresh = refresh;
  assert.equal((await run())[0].reason, 'outside_window');
  assert.equal(read().immediateNotification, null);
  assert.equal(requests.length, 2);
});

test('an account change between startup and dispatch freezes the session and keeps the mismatch visible', async (t) => {
  const { directory, owner, plan, read, requests } = await setup(t);
  const snapshot = owner.refresh().snapshot;
  const refresh = owner.refresh;
  owner.refresh = () => {
    const check = refresh();
    check.snapshot.usdPower.data[0].cashBuyingPower = '100';
    return check;
  };
  const result = await runTradingOwner(directory, plan, snapshot, owner);
  assert.equal(result[0].reason, 'reconciliation_required');
  assert.equal(read().immediateNotification, 'reconciliation_required');
  assert.equal(requests.length, 0);
});

test('restarting with a blank loss history cannot bypass a previous transfer and buy stop', async (t) => {
  const { directory, plan, owner, requests } = await setup(t);
  const { scope } = plan;
  const stored = realpathSync(mkdtempSync(join(directory, 'loss-')));
  const day = owner.refresh().risk.day;
  const loss = {
    ...day,
    date: '2025-09-29',
    account: { ...day.account, cashUsdCents: 80000n, availableUsdCents: 80000n, holdings: [] },
    flows: [{ kind: 'cash', amountKrwE4: 2000000000n, beforeKrwE4: 6000000000n }],
  };
  const prior = simulateTradingRisk(scope, [loss]).journal;
  initializeTradingOwner(stored, scope, prior);
  assert.throws(() =>
    initializeTradingOwner(stored, scope, simulateTradingRisk(scope, []).journal),
  );
  const failed = await runTradingOwner(stored, plan, owner.refresh().snapshot, owner);
  assert.equal(failed[0].reason, 'risk_unconfirmed');
  assert.equal(requests.length, 0);
  assert.deepEqual(readTradingOwner(stored, scope).journal, JSON.parse(JSON.stringify(prior)));
  const protectedRun = realpathSync(mkdtempSync(join(directory, 'protected-')));
  initializeTradingOwner(protectedRun, scope, prior);
  const refresh = owner.refresh;
  owner.refresh = () => {
    const check = refresh();
    check.risk.journal = simulateTradingRisk(scope, [day], prior).journal;
    return check;
  };
  const result = await runTradingOwner(protectedRun, plan, owner.refresh().snapshot, owner);
  assert.deepEqual(
    result.map((row) => row.reason),
    ['risk_restricted', 'risk_restricted'],
  );
  assert.equal(requests.length, 0);
  const saved = readTradingOwner(protectedRun, scope).journal;
  assert.equal(saved.entries.length, 2);
  assert.equal(simulateTradingRisk(scope, [], saved).stage, 30);
  assert.equal(saved.entries[0].flows[0].amountKrwE4, '2000000000');
});

test('storage loss during refresh prevents every send and a corrupt journal is not reinitialized', async (t) => {
  const { directory, owner, plan, requests, read } = await setup(t);
  const snapshot = owner.refresh().snapshot;
  const refresh = owner.refresh;
  owner.refresh = () => {
    chmodSync(directory, 0o500);
    return refresh();
  };
  try {
    const result = await runTradingOwner(directory, plan, snapshot, owner);
    assert.equal(result[0].reason, 'record_failed');
    assert.equal(requests.length, 0);
  } finally {
    chmodSync(directory, 0o700);
  }
  assert.equal(read().attempts.length, 0);
  const file = readdirSync(directory).find((name) => name.endsWith('.sqlite'));
  truncateSync(join(directory, file), 0);
  owner.refresh = refresh;
  assert.equal(
    (await runTradingOwner(directory, plan, snapshot, owner))[0].reason,
    'record_failed',
  );
  assert.throws(read);
  assert.equal(requests.length, 0);
});

test('a lost buy receipt commit preserves the USD and fee reservation despite a similar broker row', async (t) => {
  const { directory, run, read, owner, requests } = await setup(t);
  const submit = owner.submit;
  owner.submit = async (order) => {
    const result = await submit(order);
    if (order.side === 'BUY') chmodSync(directory, 0o500);
    return result;
  };
  try {
    assert.equal((await run())[1].status, 'acceptance_unknown');
  } finally {
    chmodSync(directory, 0o700);
  }
  const { attempts, immediateNotification } = read();
  assert.equal(immediateNotification, 'broker_confirmation_required');
  assert.equal(attempts[1].order.orderAmount, '160.00');
  assert.equal(attempts[1].feeUsdCents, '8');
  assert.equal(attempts[1].receipt.status, 'acceptance_unknown');
  owner.now = () => '2025-09-30T14:05:00Z';
  assert.equal((await run())[0].reason, 'broker_confirmation_required');
  assert.equal(requests.length, 2);
});

test('a duplicated broker order ID never establishes ownership of a second order', async (t) => {
  const { run, read, requests } = await setup(t, (response) =>
    response.end(JSON.stringify({ result: { orderId: 'duplicate' } })),
  );
  const result = await run();
  assert.deepEqual(
    result.map((r) => r.status),
    ['accepted', 'acceptance_unknown'],
  );
  assert.equal(read().immediateNotification, 'broker_confirmation_required');
  assert.equal(requests.length, 2);
});

test('an attempt write failure stops the session before POST and cannot be retried on restart', async (t) => {
  const { read, run, requests } = await setup(t);
  const write = StatementSync.prototype.run;
  let failed = false;
  const fault = t.mock.method(StatementSync.prototype, 'run', function (...args) {
    if (String(args[0]).includes('clientOrderId')) {
      failed = true;
      throw new Error('synthetic write failure');
    }
    return write.apply(this, args);
  });
  const result = await run();
  fault.mock.restore();
  assert.ok(failed);
  assert.equal(result[0].reason, 'record_failed');
  assert.equal(read().attempts.length, 0);
  assert.equal((await run())[0].reason, 'session_claimed');
  assert.equal(requests.length, 0);
});

test('reconciliation alone accepts a single deducted USD reservation and refuses a clock rollback after a mismatch', async (t) => {
  const { directory, owner, plan, run, requests } = await setup(t);
  await run();
  const observe = () =>
    reconcileTradingOwner(directory, plan.scope, owner.refresh().snapshot, owner.now());
  const refresh = owner.refresh;
  owner.now = () => '2025-09-30T14:00:00Z';
  owner.refresh = () => {
    const check = refresh();
    check.snapshot.orders.data[1].buyHold.deductedFromAvailable = true;
    check.snapshot.usdPower.data[0].cashBuyingPower = '739.92';
    return check;
  };
  assert.equal(observe().immediateNotification, null);
  owner.now = () => '2025-09-30T14:01:00Z';
  const mismatch = owner.refresh().snapshot;
  mismatch.cash.data.USD = '898';
  assert.equal(
    reconcileTradingOwner(directory, plan.scope, mismatch, owner.now()).immediateNotification,
    'reconciliation_required',
  );
  owner.now = () => '2025-09-30T14:00:59Z';
  assert.equal(observe().immediateNotification, 'reconciliation_required');
  owner.now = () => '2025-09-30T14:01:01Z';
  assert.equal(observe().immediateNotification, null);
  assert.equal(requests.length, 2);
});

test('a definitive last-moment veto consumes the session without reporting a possible send', async (t) => {
  const { run, read, owner, requests } = await setup(t);
  owner.authorize = () => false;
  assert.equal((await run())[0].reason, 'dispatch_blocked');
  assert.equal(read().attempts[0].receipt.status, 'not_sent');
  assert.equal(read().immediateNotification, null);
  assert.equal((await run())[0].reason, 'session_claimed');
  assert.equal(requests.length, 0);
});

test('stale order evidence cannot advance the saved risk journal', async (t) => {
  const { directory, plan, owner, read, requests } = await setup(t);
  const snapshot = owner.refresh().snapshot;
  const refresh = owner.refresh;
  owner.refresh = () => {
    const check = refresh();
    check.asOf = '2025-09-30T13:44:59Z';
    return check;
  };
  assert.equal(
    (await runTradingOwner(directory, plan, snapshot, owner))[0].reason,
    'time_unconfirmed',
  );
  assert.deepEqual(read().journal.entries, []);
  assert.equal(requests.length, 0);
});

test('a sale reconciled by exact terminal detail permits a buy from confirmed USD only', async (t) => {
  for (const valid of [true, false]) {
    const { plan, owner, requests, run, read } = await setup(t);
    const refresh = owner.refresh;
    owner.refresh = (id) => {
      const check = refresh();
      if (id !== 'NYSE:A') return check;
      const { snapshot, risk } = check;
      const order = snapshot.orders.data.pop();
      order.status = 'FILLED';
      delete order.buyHold;
      order.execution = {
        filledQuantity: '1.111111',
        filledAmount: '100',
        commission: '0',
        tax: '0',
      };
      snapshot.orderDetails = [
        { ...snapshot.orders, source: { endpoint: '/api/v1/orders/mock-1' }, data: order },
      ];
      snapshot.cash.data.USD = '1000';
      snapshot.usdPower.data[0].cashBuyingPower = valid ? '1000' : '999';
      snapshot.lots.data[0].disposed = '1.111111';
      snapshot.holdings.data[0].items = [];
      Object.assign(risk.day.account, {
        cashUsdCents: 100000n,
        availableUsdCents: 100000n,
        holdings: [],
      });
      risk.journal = simulateTradingRisk(plan.scope, [risk.day]).journal;
      return check;
    };
    const results = await run();
    assert.deepEqual(
      requests.map((r) => r.side),
      valid ? ['SELL', 'BUY'] : ['SELL'],
    );
    if (valid) {
      assert.equal(read().attempts[0].progress.status, 'FILLED');
      assert.equal(requests[1].orderAmount, '160.00');
    } else assert.equal(results[1].reason, 'reconciliation_required');
  }
});
