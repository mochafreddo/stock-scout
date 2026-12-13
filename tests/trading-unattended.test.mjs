import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monitorTradingNotifications } from '../scripts/trading-notification-workflow.ts';
import {
  recordTradingFailure,
  recordTradingNotificationOutage,
} from '../scripts/trading-order-owner.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import { dates, history, prove, ready, rehearsal } from './trading-unattended-fixture.mjs';

test('only completed normal supervised US sessions count, including days without signals', async (t) => {
  const app = await rehearsal(t);
  for (let i = 0; i < 19; i++) assert.deepEqual(await app.supervise(i), []);
  assert.equal((await app.supervise(18))[0].reason, 'session_claimed');
  assert.deepEqual(app.orders, []);
  const { unattended } = await app.status();
  assert.deepEqual(unattended.dates, dates.slice(0, 19));
  assert.ok(unattended.missing.includes('sessions'));
  assert.equal(unattended.liveAccepted, false);
  assert.deepEqual(
    (await app.supervise(19)).map((r) => r.status),
    ['accepted', 'accepted'],
  );
  const after = (await app.status()).unattended;
  assert.deepEqual(after.dates, dates.slice(0, 20));
  assert.ok(!after.missing.includes('sessions'));
  assert.ok(after.missing.includes('buy'));
  assert.ok(after.missing.includes('sell'));
});

test('an authenticated approval binds the displayed supervised fills, checks, control and recipient to these terms', async (t) => {
  const app = await history(t);
  const status = async () => (await app.status()).unattended;
  const approve = () => app.send('/unattended', 'approve_unattended');
  await app.fill('SELL');
  assert.ok(!(await status()).missing.includes('sell'));
  assert.ok((await status()).missing.includes('buy'));
  await app.fill('BUY');
  assert.ok(!(await status()).missing.includes('buy'));
  assert.equal((await approve()).status, 409);
  const proof = await prove(app);
  const ready = await status();
  assert.deepEqual(ready.missing, []);
  assert.deepEqual(ready.fills, [
    { date: dates[19], side: 'BUY', listingId: 'NYSE:A', quantity: '0.5' },
    { date: dates[19], side: 'SELL', listingId: 'NYSE:E:US1234567890', quantity: '1' },
  ]);
  assert.equal(ready.recipient, 'synthetic-inbox');
  assert.equal(ready.approved, false);
  assert.equal(ready.liveAccepted, false);
  const fields = await app.fields();
  assert.equal(fields.target, ready.target);
  const form = { ...fields, action: 'approve_unattended' };
  const other = await app.open();
  assert.equal((await other.request('/unattended', form)).status, 401);
  assert.equal((await app.request('/unattended', { ...form, nonce: 'expired' })).status, 403);
  assert.equal((await app.request('/unattended', { ...form, action: 'activate' })).status, 409);
  for (const [field, value, missing] of [
    ['mode', 'live', 'scope'],
    ['binding', 'other', 'scope'],
    ['fault', 'failed', 'fault'],
    ['restart', undefined, 'restart'],
    ['dedup', 'untested', 'dedup'],
    ['phone', { ...proof.phone, stopAt: proof.phone.resumeAt }, 'phone_stop'],
    ['phone', { ...proof.phone, resumeAt: proof.phone.stopAt }, 'phone_resume'],
    ['receipt', { ...proof.receipt, recipient: 'other' }, 'receipt'],
    ['receipt', { ...proof.receipt, confirmedAt: proof.phone.resumeAt }, 'receipt'],
    ['blockers', ['unresolved'], 'blockers'],
    ['blockers', undefined, 'blockers'],
    ['checkedAt', `${dates[19]}T14:00:00Z`, 'checkedAt'],
  ]) {
    const before = proof[field];
    proof[field] = value;
    assert.ok((await status()).missing.includes(missing), field);
    assert.equal((await approve()).status, 409);
    proof[field] = before;
  }
  proof.checkedAt = `${dates[19]}T13:45:05.5Z`;
  assert.equal((await app.request('/unattended', form)).status, 409);
  assert.equal((await approve()).status, 303);
  assert.equal((await approve()).status, 409);
  assert.equal((await status()).approved, true);
  assert.equal((await status()).liveAccepted, false);
  assert.equal(app.orders.length, 2);
});

test('a separate approval survives absence and restart without a supervisor and cannot replay a session', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const app = await ready(t);
  assert.equal((await app.status()).unattended.approved, false);
  assert.equal((await app.send('/unattended', 'approve_unattended')).status, 303);
  const { plan, owner } = app.next();
  t.mock.timers.tick(1000 * 86400 * 60);
  assert.equal((await app.request('/status')).status, 401);
  app.server.closeAllConnections();
  app.server.close();
  const next = await app.open();
  assert.equal((await next.server.runSupervisedOrders(plan, owner))[0].reason, 'supervision');
  assert.deepEqual(
    (await next.server.runUnattendedOrders(plan, owner)).map((row) => row.status),
    ['accepted', 'accepted'],
  );
  assert.deepEqual(
    app.orders.map((o) => o.side),
    ['SELL', 'BUY', 'SELL', 'BUY'],
  );
  assert.equal(app.orders[2].quantity, '0.111111');
  await next.login();
  const status = await next.status();
  assert.equal(status.unattended.approved, true);
  assert.equal(status.unattended.liveAccepted, false);
  assert.equal(status.liveOrders, false);
  assert.equal(status.supervision, 'disconnected');
  assert.equal(status.limited.spentUsdCents, '5000');
  assert.deepEqual(status.unattended.dates, dates.slice(0, 20));
  const retry = await app.open();
  assert.equal((await retry.server.runUnattendedOrders(plan, owner))[0].reason, 'session_claimed');
  assert.equal(app.orders.length, 4);
});

test('a buy fill without a reconciled sell or unresolved owner faults cannot pass', async (t) => {
  const app = await history(t);
  await app.fill('BUY');
  const afterBuy = (await app.status()).unattended;
  assert.ok(!afterBuy.missing.includes('buy'));
  assert.ok(afterBuy.missing.includes('sell'));
  await app.fill('SELL');
  await prove(app);
  const { nonce, revision, target } = await app.fields();
  assert.equal((await app.send('/control', 'stop')).status, 303);
  assert.equal(
    (await app.request('/unattended', { nonce, revision, target, action: 'approve_unattended' }))
      .status,
    409,
  );
  assert.ok((await app.status()).unattended.missing.includes('blockers'));
  assert.equal((await app.send('/unattended', 'approve_unattended')).status, 409);
});

test('a start or an exploratory no-signal replay is not a normal supervised day', async (t) => {
  const app = await rehearsal(t);
  const response = await app.send('/supervision', 'start');
  try {
    assert.deepEqual((await app.status()).unattended.dates, []);
    const { plan, owner } = app.day(0);
    plan.day.sampleUse = 'exploratory';
    assert.deepEqual(await app.server.runSupervisedOrders(plan, owner), []);
    assert.deepEqual((await app.status()).unattended.dates, []);
  } finally {
    await response.body.cancel();
  }
});

test('neither complete evidence nor limited approval can dispatch without independent approval', async (t) => {
  const app = await ready(t);
  const { plan, owner } = app.next();
  assert.equal((await app.server.runUnattendedOrders(plan, owner))[0].reason, 'unattended');
  assert.equal(app.orders.length, 2);
});

test('a changed review must not be accepted after another stop and resume pair', async (t) => {
  const app = await ready(t);
  assert.equal((await app.send('/control', 'stop')).status, 303);
  app.control.now = () => `${dates[19]}T13:45:07Z`;
  assert.equal((await app.send('/control', 'resume')).status, 303);
  app.proof.receipt.confirmedAt = `${dates[19]}T13:45:08Z`;
  app.proof.checkedAt = `${dates[19]}T13:45:09Z`;
  app.control.now = () => `${dates[19]}T13:45:10Z`;
  assert.deepEqual((await app.status()).control.reasons, []);
  assert.equal((await app.send('/unattended', 'approve_unattended')).status, 409);
});

async function approved(t, cap) {
  const app = await ready(t, cap);
  assert.equal((await app.send('/unattended', 'approve_unattended')).status, 303);
  const { plan, owner } = app.next();
  return { ...app, plan, owner, run: () => app.server.runUnattendedOrders(plan, owner) };
}

for (const [name, change] of [
  [
    'changed scope',
    (app) => {
      app.control.scope.annualVolatilityLimit = 0.2;
    },
  ],
  [
    'withdrawn sell permission',
    (app) => {
      app.supervision.sellListingIds = [];
    },
  ],
  [
    'new blocker',
    (app) => {
      app.proof.blockers.push('unresolved');
    },
  ],
  [
    'unavailable console',
    (app) => {
      app.display.mode = 'unknown';
    },
  ],
  [
    'a different account',
    (app) => {
      app.display.accountId = 'another';
    },
  ],
  [
    'unauthorized live setting',
    (app) => {
      app.display.mode = 'unattended';
    },
  ],
]) {
  test(`${name} at final authorization blocks dispatch`, async (t) => {
    const app = await approved(t);
    app.owner.authorize = () => {
      change(app);
      return true;
    };
    assert.equal((await app.run())[0].reason, 'dispatch_blocked');
    assert.equal(app.orders.length, 2);
  });
}

test('a manual stop during refresh wins, persists, and blocks a stale resume', async (t) => {
  const app = await approved(t);
  const { revision, nonce } = await app.fields();
  const refresh = app.owner.refresh;
  app.owner.refresh = async () => {
    assert.equal((await app.send('/control', 'stop')).status, 303);
    return refresh();
  };
  app.control.snapshot = () => refresh().snapshot;
  assert.equal((await app.run())[0].reason, 'emergency_stop');
  assert.equal((await app.request('/control', { revision, nonce, action: 'resume' })).status, 409);
  const next = await app.open();
  assert.equal(
    (await next.server.runUnattendedOrders(app.plan, app.owner))[0].reason,
    'emergency_stop',
  );
  assert.equal(app.orders.length, 2);
});

test('a persisted control failure blocks both sides after approval', async (t) => {
  const app = await approved(t);
  recordTradingFailure(app.control, 'control');
  assert.equal((await app.run())[0].reason, 'control');
  assert.equal(app.orders.length, 2);
});

for (const allow of [false, true]) {
  test(`urgent outage holds buys and permits only verified reductions, approved=${allow}`, async (t) => {
    const app = await approved(t);
    recordTradingNotificationOutage(app.control);
    const refresh = app.owner.refresh;
    app.owner.refresh = () => {
      const check = refresh();
      check.reduction = {
        ...app.plan.scope,
        date: dates[20],
        listingId: 'NYSE:E:US1234567890',
        quantity: '0.111111',
        preapproved: allow,
        riskReducing: true,
        unaffected: true,
        orders: true,
        fills: true,
        holdings: true,
        price: true,
      };
      return check;
    };
    const result = await app.run();
    assert.equal(result.at(-1).reason, 'risk_restricted');
    assert.deepEqual(
      app.orders.slice(2).map((o) => o.side),
      allow ? ['SELL'] : [],
    );
  });
}

test('a new sale cannot replenish cumulative capacity or resize the buy', async (t) => {
  const app = await approved(t, '16008');
  const refresh = app.owner.refresh;
  app.owner.refresh = () => {
    const check = refresh();
    check.snapshot.holdings.data[0].items[1].marketValue.amount = '40';
    check.risk.day.account.holdings[0].value = 4000n;
    const prior = { ...check.risk.journal, entries: check.risk.journal.entries.slice(0, -1) };
    check.risk.journal = simulateTradingRisk(app.plan.scope, [check.risk.day], prior).journal;
    return check;
  };
  const result = await app.run();
  assert.equal(result.at(-1).reason, 'dispatch_blocked');
  assert.deepEqual(
    app.orders.slice(2).map((o) => o.side),
    ['SELL'],
  );
  assert.equal((await app.status()).limited.remainingUsdCents, '11008');
});

test('a no-signal day with unresolved risk evidence is not normal', async (t) => {
  const app = await rehearsal(t);
  const { owner } = app.day(0);
  await monitorTradingNotifications(app.control, { ...owner.refresh().risk.day, account: null });
  assert.ok((await app.status()).control.reasons.includes('risk_unconfirmed'));
  assert.deepEqual(await app.supervise(0, false), []);
  assert.deepEqual((await app.status()).unattended.dates, []);
});

test('returning to an older cap cannot revive approval or count days under a different activation', async (t) => {
  const app = await approved(t);
  for (const cap of ['40000', '30000']) {
    app.supervision.buyCapUsdCents = cap;
    assert.equal((await app.send('/supervision', 'activate')).status, 303);
  }
  const { unattended } = await app.status();
  assert.equal(unattended.approved, false);
  assert.deepEqual(unattended.dates, []);
  assert.equal((await app.run())[0].reason, 'unattended');
  assert.equal(app.orders.length, 2);
});

test('a supervised no-signal session needs a matching risk valuation for that US day', async (t) => {
  const app = await rehearsal(t);
  for (const i of [0, 1, 2]) {
    const { owner, plan } = app.day(i);
    const risk = i === 1 ? owner.refresh().risk.day : undefined;
    const response = await app.send('/supervision', 'start');
    try {
      assert.deepEqual(await app.server.runSupervisedOrders(plan, owner, risk), []);
    } finally {
      await response.body.cancel();
    }
  }
  assert.deepEqual((await app.status()).unattended.dates, [dates[1]]);
  assert.deepEqual(app.orders, []);
});

test('a passed and adopted strategy can operate after its final validation decision', async (t) => {
  const app = await rehearsal(t);
  const { plan, owner } = app.day(19, '2025-10-01');
  assert.ok(plan.day.date > plan.strategy.through);
  const response = await app.send('/supervision', 'start');
  assert.equal(response.status, 200);
  try {
    const results = await app.server.runSupervisedOrders(plan, owner);
    assert.deepEqual(
      results.map((row) => row.status),
      ['accepted', 'accepted'],
    );
    assert.deepEqual((await app.status()).unattended.dates, [plan.day.date]);
  } finally {
    await response.body.cancel();
  }
});

test('verified exclusions allow a normal no-signal session only with a real decision', async (t) => {
  const app = await rehearsal(t);
  for (const [index, kind] of ['REIT', 'ETF', 'unknown', 'only', 'empty'].entries()) {
    const { plan, owner } = app.day(index);
    const { data } = plan.day.listing.markets[0];
    const [first, second] = data;
    if (kind === 'empty') data.length = 0;
    else if (kind === 'only') first.securityType = second.securityType = 'REIT';
    else second.securityType = kind === 'unknown' ? 'ETF' : kind;
    if (kind === 'ETF')
      plan.day.etfEvidence = [
        {
          symbol: 'E',
          market: 'NYSE',
          isinCode: second.isinCode,
          leveraged: true,
          inverse: false,
          source: 'synthetic',
          validFrom: dates[0],
          validThrough: dates[20],
          observedAt: plan.asOf,
        },
      ];
    const response = await app.send('/supervision', 'start');
    try {
      const results = await app.server.runSupervisedOrders(plan, owner, owner.refresh().risk.day);
      if (kind === 'unknown') assert.equal(results[0].reason, 'ETF_ELIGIBILITY_UNCONFIRMED');
      else assert.deepEqual(results, []);
    } finally {
      await response.body.cancel();
    }
  }
  assert.deepEqual((await app.status()).unattended.dates, dates.slice(0, 2));
  assert.deepEqual(app.orders, []);
});
