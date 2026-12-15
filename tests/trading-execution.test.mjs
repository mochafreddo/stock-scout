import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { executeTradingSession } from '../scripts/trading-execution.ts';
import { freezeTradingStrategies } from '../scripts/trading-strategy.ts';
import { applyLoss, executionFixture } from './trading-execution-fixture.mjs';

async function run(change = () => {}, now, reply, markets) {
  const requests = [];
  await using server = createServer(async (request, response) => {
    requests.push({
      method: request.method,
      path: request.url,
      body: JSON.parse(await text(request)),
    });
    if (reply) reply(response, requests);
    else response.end(JSON.stringify({ result: { orderId: `mock-${requests.length}` } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const fixture = executionFixture(server.address().port, now, undefined, false, markets);
  change(fixture);
  const result = await executeTradingSession(fixture.plan, fixture.owner);
  return { ...fixture, result, requests };
}

test('at +15 the next regular session sells authorized fractional shares then sizes a USD buy against fresh cash', async () => {
  const { requests, result, attempts } = await run(({ owner }) => {
    const refresh = owner.refresh;
    owner.refresh = (id) => {
      const current = refresh();
      if (id === 'NYSE:A') current.snapshot.usdPower.data[0].cashBuyingPower = '10.01';
      return current;
    };
  });
  assert.deepEqual(
    result.map((row) => row.status),
    ['accepted', 'accepted'],
  );
  assert.equal(attempts.length, 2);
  assert.deepEqual(requests, [
    {
      method: 'POST',
      path: '/api/v1/orders',
      body: {
        symbol: 'E',
        side: 'SELL',
        orderType: 'MARKET',
        quantity: '1.111111',
        clientOrderId: attempts[0].order.clientOrderId,
      },
    },
    {
      method: 'POST',
      path: '/api/v1/orders',
      body: {
        symbol: 'A',
        side: 'BUY',
        orderType: 'MARKET',
        orderAmount: '10.00',
        clientOrderId: attempts[1].order.clientOrderId,
      },
    },
  ]);
  assert.equal(attempts[1].feeUsdCents, '1');
  assert.equal(attempts[0].signalDate, '2025-09-29');
});

test('one session only, from +15 inclusive until +20 exclusive, never replayed on another day', async () => {
  for (const now of ['2025-09-30T13:44:59.999Z', '2025-09-30T13:50:00Z', '2025-10-01T13:45:00Z']) {
    const { requests, result } = await run(({ owner }) => {
      owner.now = () => now;
    });
    assert.equal(requests.length, 0, now);
    assert.equal(result[0].reason, 'outside_window');
  }
  const lastSlot = await run(undefined, '2025-09-30T13:49:59.999Z');
  assert.deepEqual(
    lastSlot.requests.map((r) => r.body.side),
    ['SELL'],
  );
  const { plan, owner, requests, attempts } = await run(undefined, '2025-09-30T13:49:58.999Z');
  assert.equal(requests.length, 2);
  assert.equal(attempts[1].order.now, '2025-09-30T13:49:59.999Z');
  owner.now = () => plan.asOf;
  assert.deepEqual(await executeTradingSession(plan, owner), [
    { status: 'held', reason: 'session_claimed' },
  ]);
});

function changeCheck(change) {
  return ({ owner }) => {
    const refresh = owner.refresh;
    owner.refresh = (id) => {
      const current = refresh();
      change(current, id);
      return current;
    };
  };
}

test('rechecks actual early close and exclusive acceptance cutoff for each send', async () => {
  for (const change of [
    (current) => {
      current.session.data[0].today.regularMarket.endTime = '2025-09-30T14:44:59Z';
    },
    (current) => {
      current.conditions[0].orderableUntil = current.asOf;
    },
    (current) => {
      current.session.data[0].today.regularMarket = null;
    },
    (current) => {
      current.session.retrievedAt = '2025-09-30T13:46:00Z';
    },
    (current) => {
      current.session.data[0].today.regularMarket.startTime = '2025-09-30T13:31:00Z';
    },
  ]) {
    const { requests, result } = await run(
      changeCheck((current, id) => {
        if (id === 'NYSE:A') change(current);
      }),
    );
    assert.deepEqual(
      requests.map((r) => r.body.side),
      ['SELL'],
    );
    assert.equal(result[1].status, 'held');
  }
  const early = await run(
    changeCheck((current) => {
      current.session.data[0].today.regularMarket.endTime = '2025-09-30T18:00:00Z';
    }),
  );
  assert.equal(early.requests.length, 2);
});

test('each send needs current listing, market, account and request budget evidence', async () => {
  for (const [reason, change] of [
    [
      'listing_unknown',
      (c) => {
        c.snapshot.stocks.data[0].market = 'NASDAQ';
      },
    ],
    [
      'listing_unknown',
      (c) => {
        c.snapshot.stocks.data.push({ ...c.snapshot.stocks.data[0], market: 'AMEX' });
      },
    ],
    [
      'EXECUTION_UNCONFIRMED',
      (c) => {
        delete c.quotes[0].sourceTime;
      },
    ],
    [
      'EXECUTION_UNCONFIRMED',
      (c) => {
        c.prices[0].session = 'pre';
      },
    ],
    [
      'EXECUTION_UNCONFIRMED',
      (c) => {
        c.quotes[0].market = 'NASDAQ';
      },
    ],
    [
      'EXECUTION_UNCONFIRMED',
      (c) => {
        c.quotes[0].availableAt = '2025-09-30T13:45:00.001Z';
      },
    ],
    [
      'EXECUTION_UNCONFIRMED',
      (c) => {
        c.conditions[0].buy = false;
      },
    ],
    [
      'STALE_MARKET',
      (c) => {
        c.prices[0].sourceTime = '2025-09-30T13:44:29.999Z';
      },
    ],
    [
      'PRICE_MOVE',
      (c) => {
        c.prices[0].price = '108.16';
      },
    ],
    [
      'SPREAD',
      (c) => {
        c.quotes[0].ask = '105.32';
      },
    ],
    [
      'missing_usdPower',
      (c) => {
        c.snapshot.usdPower.status = 'error';
      },
    ],
    [
      'insufficient_usd',
      (c) => {
        c.snapshot.usdPower.data[0].cashBuyingPower = '0';
      },
    ],
    [
      'request_limit',
      (c) => {
        c.requiredRequests = 11;
      },
    ],
    [
      'request_count_unconfirmed',
      (c) => {
        delete c.requiredRequests;
      },
    ],
    [
      'order_limit',
      (c) => {
        c.fractional = false;
      },
    ],
    [
      'order_limit',
      (c) => {
        c.maxBuyUsd = '159.99';
      },
    ],
  ]) {
    const { requests, result } = await run(
      changeCheck((current, id) => {
        if (id === 'NYSE:A') change(current);
      }),
    );
    assert.deepEqual(
      requests.map((r) => r.body.side),
      ['SELL'],
      reason,
    );
    assert.equal(result[1].reason, reason);
  }
});

test('holds a conflicting manual or conditional order without changing it or blocking another listing', async () => {
  for (const apply of [
    (c) =>
      c.snapshot.orders.data.push({
        symbol: 'E',
        currency: 'USD',
        orderId: 'manual',
        side: 'SELL',
        quantity: '0.1',
        status: 'PENDING',
        execution: { filledQuantity: '0' },
      }),
    (c) =>
      c.snapshot.conditions.data.push({
        conditionalOrderId: 'watch',
        symbol: 'E',
        market: 'US',
        type: 'SINGLE',
        status: 'WATCHING',
        quantity: '0.2',
        first: { status: 'WATCHING', orderSide: 'SELL' },
      }),
  ]) {
    const { requests, result } = await run(changeCheck(apply));
    assert.deepEqual(
      requests.map((r) => [r.method, r.body.side]),
      [['POST', 'BUY']],
    );
    assert.equal(result[0].reason, 'order_conflict');
  }
});

test('unavailable signal evidence remains visible and no other session can reuse the signal', async () => {
  const missing = await run(({ plan }) => {
    plan.day.quotes.shift();
  });
  assert.equal(missing.requests.length, 1);
  assert.equal(
    missing.result.find((row) => row.listingId === 'NYSE:A').reason,
    'EXECUTION_UNCONFIRMED',
  );
  for (const change of [
    (plan) => {
      plan.scope.strategyVersion = 'other';
    },
    (plan) => {
      plan.strategy = { ...plan.strategy, maxAgeSeconds: 50 };
    },
    (plan) => {
      plan.day.calendar.splice(1, 1);
    },
    (plan) => {
      plan.day.listing.basis = 'current_only';
    },
    (plan) => {
      plan.day.candlePages[0].batch.retrievedAt = '2025-09-30T13:47:00Z';
    },
  ]) {
    const { requests, result } = await run(({ plan }) => change(plan));
    assert.equal(requests.length, 0);
    assert.ok(result.some((row) => row.status === 'held'));
  }
});

test('honors the saved risk journal and a reduction approval for this sale alone under a sticky 30% stop', async () => {
  for (const [stage, approved, expected] of [
    [20, false, ['SELL']],
    [30, false, []],
    [30, true, ['SELL']],
  ]) {
    const { requests, result } = await run(({ plan, owner }) => {
      const refresh = owner.refresh;
      owner.refresh = (id) => {
        const check = refresh(id);
        applyLoss(plan.scope, check, stage, approved);
        return check;
      };
    });
    assert.deepEqual(
      requests.map((r) => r.body.side),
      expected,
    );
    assert.equal(result.at(-1).reason, 'risk_restricted');
  }
  for (const change of [
    (c) => {
      c.risk.journal.entries = [];
    },
    (c) => {
      c.risk.journal.strategyVersion = 'other';
    },
    (c) => {
      c.risk.journal.accountId = 'other';
    },
    (c) => {
      c.risk.journal.entries[0].equityKrwE4 = '123';
    },
    (c) => {
      c.risk.journal.pendingDate = '2025-10-01';
    },
    (c) => {
      c.control = 'stopped';
    },
    (c) => {
      delete c.control;
    },
    (c) => {
      c.control = 'reduce_only';
    },
    (c) => {
      c.risk = null;
    },
  ]) {
    const { requests, result } = await run(changeCheck(change));
    assert.equal(requests.length, 0);
    assert.equal(result[0].status, 'held');
  }
});

test('a lost response is never retried and a missing or mismatched receipt blocks dependent allocation', async () => {
  for (const reply of [
    (response) => response.destroy(),
    (response) => {
      response.writeHead(503);
      response.end('{}');
    },
  ]) {
    const { requests, result } = await run(undefined, undefined, reply);
    assert.equal(requests.length, 1);
    assert.equal(result[0].status, 'acceptance_unknown');
    assert.equal(result[1].reason, 'reconciliation_required');
  }
  for (const change of [
    (c) => {
      c.snapshot.orders.data = [];
    },
    (c) => {
      c.snapshot.orders.data[0].orderId = 'similar';
    },
    (c) => {
      c.snapshot.orders.data[0].quantity = '0.1';
    },
  ]) {
    const { requests, result } = await run(
      changeCheck((c, id) => {
        if (id === 'NYSE:A') change(c);
      }),
    );
    assert.equal(requests.length, 1);
    assert.equal(result[1].reason, 'reconciliation_required');
  }
});

test('record failure, late stop, stale refresh or expired session at dispatch sends nothing', async () => {
  for (const change of [
    (owner) => {
      owner.recordAttempt = () => false;
    },
    (owner) => {
      owner.recordAttempt = () => {
        owner.authorize = () => false;
        return true;
      };
    },
    (owner) => {
      owner.recordAttempt = () => {
        owner.now = () => '2025-09-30T13:50:00Z';
        return true;
      };
    },
    (owner) => {
      const refresh = owner.refresh;
      owner.refresh = () => {
        const current = refresh();
        owner.now = () => '2025-09-30T13:46:00Z';
        return current;
      };
    },
  ]) {
    const { requests, result } = await run(({ owner }) => change(owner));
    assert.equal(requests.length, 0);
    assert.equal(result[0].status, 'held');
  }
});

test('cannot reuse one shared request slot, or let a delayed reduction escape its window', async () => {
  const sameSlot = await run(({ owner, plan }) => {
    owner.now = () => plan.asOf;
  });
  assert.equal(sameSlot.requests.length, 1);
  assert.equal(sameSlot.result[1].reason, 'request_limit');
  for (const now of ['2025-09-30T13:44:59.999Z', '2025-09-30T13:50:00Z']) {
    const { requests } = await run(({ plan, owner }) => {
      const refresh = owner.refresh;
      owner.refresh = () => {
        owner.now = () => now;
        const current = refresh();
        applyLoss(plan.scope, current, 30, true);
        return current;
      };
    });
    assert.equal(requests.length, 0);
  }
});

test('fresh controls, eligibility and the fixed version must refer to the active session', async () => {
  for (const change of [
    (current) => {
      current.session.retrievedAt = '2025-09-30T13:00:00Z';
    },
    (current) => {
      current.conditions[1].availableAt = '2025-09-30T13:00:00Z';
    },
    (current) => {
      current.strategyVersion = 'replaced';
    },
    (current) => {
      current.maxSellQuantity = '1.111110';
    },
    (current) => {
      current.snapshot.source = 'live';
    },
    (current) => {
      current.snapshot.lots.data[0].origin = 'manual';
    },
  ]) {
    const { requests, result } = await run(
      changeCheck((c, id) => {
        if (id.startsWith('NYSE:E')) change(c);
      }),
    );
    assert.equal(result[0].status, 'held');
    assert.deepEqual(
      requests.map((row) => row.body.side),
      ['BUY'],
    );
  }
});

test('the next refresh cannot erase the persisted risk history or clear a buy stop mid-session', async () => {
  const { requests, result } = await run(({ plan, owner }) => {
    const refresh = owner.refresh;
    owner.refresh = (id) => {
      const current = refresh();
      if (id.startsWith('NYSE:E')) applyLoss(plan.scope, current, 20, false);
      return current;
    };
  });
  assert.deepEqual(
    requests.map((r) => r.body.side),
    ['SELL'],
  );
  assert.equal(result[1].reason, 'risk_unconfirmed');
});

test('a failed refresh never reuses a previous decision and a failed write never reaches the transport', async () => {
  for (const change of [
    (owner) => {
      owner.refresh = () => {
        throw new Error('read failed');
      };
    },
    (owner) => {
      owner.recordAttempt = () => {
        throw new Error('write failed');
      };
    },
    (owner) => {
      owner.authorize = () => {
        throw new Error('control failed');
      };
    },
  ]) {
    const { requests, result } = await run(({ owner }) => change(owner));
    assert.equal(requests.length, 0);
    assert.equal(result[0].status, 'held');
  }
});

test('a missing peer cannot promote a relative momentum buy, while an excluded type can be ignored', async () => {
  for (const excluded of [false, true]) {
    const { requests, result } = await run(({ plan, owner }) => {
      const strategy = freezeTradingStrategies(plan.strategy)[3];
      plan.strategy = strategy;
      plan.scope.strategyVersion = strategy.version;
      const refresh = owner.refresh;
      owner.refresh = () => ({ ...refresh(), strategyVersion: strategy.version });
      for (const page of plan.day.candlePages) page.batch.data.pop();
      if (excluded) plan.day.listing.markets[0].data[1].securityType = 'REIT';
    });
    assert.deepEqual(
      requests.map((r) => r.body.symbol),
      excluded ? ['A'] : [],
    );
    if (!excluded)
      assert.equal(result.find((row) => row.listingId === 'NYSE:A').reason, 'MOMENTUM_UNCONFIRMED');
  }
});

test('a scan finishing after the cutoff holds buys without blocking the authorized sale', async () => {
  const { requests, result } = await run(({ plan }) => {
    plan.scanCompletedAt = '2025-09-30T12:30:00.001Z';
  });
  assert.deepEqual(
    requests.map((r) => r.body.side),
    ['SELL'],
  );
  assert.ok(result.some((r) => r.reason === 'scan_unconfirmed'));
});

test('a late candle page cannot be concealed by an earlier scan timestamp', async () => {
  const { requests } = await run(({ plan }) => {
    plan.day.candlePages[0].batch.retrievedAt = '2025-09-30T12:31:00Z';
  });
  assert.deepEqual(
    requests.map((r) => r.body.side),
    ['SELL'],
  );
});

test('missing completion and a late market list each prevent buys', async () => {
  for (const change of [
    ({ plan }) => {
      plan.scanCompletedAt = null;
    },
    ({ plan }) => {
      plan.day.listing.markets[0].retrievedAt = '2025-09-30T12:31:00Z';
    },
  ]) {
    const verifiedDays = [];
    const { requests } = await run((fixture) => {
      change(fixture);
      const claim = fixture.owner.claimSession;
      fixture.owner.claimSession = (key, verified) => {
        verifiedDays.push(verified);
        return claim(key, verified);
      };
    });
    assert.deepEqual(verifiedDays, [false]);
    assert.deepEqual(
      requests.map((r) => r.body.side),
      ['SELL'],
    );
  }
});

test('ETF eligibility must be known before scan completion', async () => {
  for (const [observedAt, sides] of [
    ['2025-09-30T12:30:00Z', ['SELL', 'BUY']],
    ['2025-09-30T12:31:00Z', ['SELL']],
  ]) {
    const { requests } = await run(({ plan }) => {
      plan.day.listing.markets[0].data[0].securityType = 'ETF';
      plan.day.etfEvidence = [
        {
          symbol: 'A',
          market: 'NYSE',
          isinCode: null,
          leveraged: false,
          inverse: false,
          source: 'synthetic',
          category: 'ordinary_equity',
          validFrom: plan.day.date,
          validThrough: plan.day.date,
          observedAt,
        },
      ];
    });
    assert.deepEqual(
      requests.map((r) => r.body.side),
      sides,
    );
  }
});

test('a corrected earlier opening moves the buy scan deadline before dispatch', async () => {
  const { requests } = await run(
    changeCheck((current, id) => {
      if (id === 'NYSE:A')
        current.session.data[0].today.regularMarket.startTime = '2025-09-30T13:29:00Z';
    }),
  );
  assert.deepEqual(
    requests.map((r) => r.body.side),
    ['SELL'],
  );
});

test('late ETF exclusion cannot promote another listing in the relative ranking', async () => {
  const { requests } = await run(({ plan, owner }) => {
    const strategy = freezeTradingStrategies(plan.strategy)[3];
    plan.strategy = strategy;
    plan.scope.strategyVersion = strategy.version;
    const refresh = owner.refresh;
    owner.refresh = () => ({ ...refresh(), strategyVersion: strategy.version });
    const peer = plan.day.listing.markets[0].data[1];
    peer.securityType = 'ETF';
    plan.day.etfEvidence = [
      {
        symbol: 'E',
        market: 'NYSE',
        isinCode: peer.isinCode,
        leveraged: true,
        inverse: false,
        source: 'synthetic',
        validFrom: plan.day.date,
        validThrough: plan.day.date,
        observedAt: '2025-09-30T12:31:00Z',
      },
    ];
  });
  assert.deepEqual(requests, []);
});

test('an unresolved common share competing for cash holds a buy without suppressing a sale', async () => {
  for (const available of ['250', '900']) {
    const { requests, result } = await run(({ plan, owner }) => {
      const market = plan.day.listing.markets[0];
      market.data.push({ ...market.data[0], symbol: 'X' });
      const refresh = owner.refresh;
      owner.refresh = () => {
        const check = refresh();
        check.snapshot.usdPower.data[0].cashBuyingPower = available;
        return check;
      };
    });
    assert.deepEqual(
      requests.map((r) => r.body.side),
      available === '250' ? ['SELL'] : ['SELL', 'BUY'],
    );
    if (available === '250')
      assert.equal(
        result.find((row) => row.listingId === 'NYSE:A').reason,
        'allocation_unconfirmed',
      );
  }
});

function useCommonMomentum(plan, owner) {
  const strategy = freezeTradingStrategies({ ...plan.strategy, universe: 'us_common_120' })[3];
  plan.strategy = strategy;
  plan.scope.strategyVersion = strategy.version;
  const refresh = owner.refresh;
  owner.refresh = () => ({ ...refresh(), strategyVersion: strategy.version });
}

test('a newly listed peer needs matching evidence available before the scan cutoff', async () => {
  for (const when of ['12:00:00', '13:00:00']) {
    const { requests } = await run(({ plan, owner }) => {
      useCommonMomentum(plan, owner);
      for (const page of plan.day.candlePages) page.batch.data.pop();
      plan.day.firstTradingDays = [
        {
          symbol: 'E',
          market: 'NYSE',
          isinCode: 'US1234567890',
          source: 'synthetic',
          availableAt: `2025-09-30T${when}Z`,
          date: '2025-09-29',
        },
      ];
    });
    assert.deepEqual(
      requests.map((r) => r.body.symbol),
      when === '12:00:00' ? ['A'] : [],
    );
  }
});

test('a disputed higher priority buy cannot finance a lower priority top-up', async () => {
  const { requests, result } = await run(({ plan, owner }) => {
    const market = plan.day.listing.markets[0];
    market.data.push({ ...market.data[0], symbol: 'X' });
    const bar = plan.day.candlePages[0].batch.data[1].data[0];
    Object.assign(bar, { openPrice: '102', highPrice: '102', lowPrice: '102', closePrice: '102' });
    function reprice(day) {
      day.prices[1].price = '102';
      Object.assign(day.quotes[1], { bid: '102', ask: '102' });
    }
    reprice(plan.day);
    const refresh = owner.refresh;
    owner.refresh = () => {
      const check = refresh();
      reprice(check);
      check.snapshot.usdPower.data[0].cashBuyingPower = '250';
      return check;
    };
  });
  assert.deepEqual(requests, []);
  assert.deepEqual(
    result.filter((row) => row.reason === 'allocation_unconfirmed').map((row) => row.listingId),
    ['NYSE:A', 'NYSE:E:US1234567890'],
  );
});

test('a verified bar preceding a claimed first session contradicts short history even with another gap', async () => {
  const { requests, result } = await run(({ plan, owner }) => {
    useCommonMomentum(plan, owner);
    const page = plan.day.candlePages[1].batch.data[1].data;
    page.splice(5, 1);
    plan.day.firstTradingDays = [
      {
        symbol: 'E',
        market: 'NYSE',
        isinCode: 'US1234567890',
        source: 'synthetic',
        availableAt: '2025-09-30T12:00:00Z',
        date: page.at(-2).timestamp.slice(0, 10),
      },
    ];
  });
  assert.deepEqual(requests, []);
  assert.ok(result.some((row) => row.reason === 'MOMENTUM_UNCONFIRMED'));
});

test('late ETF classification does not delay a common-only buy', async () => {
  const { requests } = await run(({ plan, owner }) => {
    useCommonMomentum(plan, owner);
    plan.day.listing.markets[0].data[1].securityType = 'ETF';
    plan.day.etfEvidence = [
      {
        symbol: 'E',
        market: 'NYSE',
        isinCode: 'US1234567890',
        source: 'synthetic',
        observedAt: '2025-09-30T13:00:00Z',
        validFrom: plan.day.date,
        validThrough: plan.day.date,
        leveraged: false,
        inverse: false,
        category: 'ordinary_equity',
      },
    ];
  });
  assert.deepEqual(
    requests.map((r) => r.body.symbol),
    ['A'],
  );
});

function threeMarketSession({ plan, owner }) {
  const strategy = freezeTradingStrategies({
    ...plan.strategy,
    universe: 'us_three_market_common_120',
  })[2];
  plan.strategy = strategy;
  plan.scope.strategyVersion = strategy.version;
  const refresh = owner.refresh;
  owner.refresh = () => ({ ...refresh(), strategyVersion: strategy.version });
}

test('late US_ETC sale history does not block a timely three-market buy', async () => {
  const { requests } = await run(
    (fixture) => {
      threeMarketSession(fixture);
      for (const page of [...fixture.plan.day.candlePages]) {
        const row = page.batch.data.pop();
        const retrievedAt = '2025-09-30T12:31:00Z';
        row.retrievedAt = retrievedAt;
        fixture.plan.day.candlePages.push({
          through: page.through,
          batch: { ...page.batch, retrievedAt, data: [row] },
        });
      }
    },
    undefined,
    undefined,
    { E: 'US_ETC' },
  );
  assert.deepEqual(
    requests.map((r) => r.body.side),
    ['SELL', 'BUY'],
  );
});

test('US_ETC entry signals send no buy and missing or conflicting lists cannot fund a buy', async () => {
  const outside = await run(threeMarketSession, undefined, undefined, { A: 'US_ETC' });
  assert.deepEqual(
    outside.requests.map((r) => r.body.side),
    ['SELL'],
  );
  for (const duplicate of [false, true]) {
    const { requests } = await run((fixture) => {
      threeMarketSession(fixture);
      const { markets } = fixture.plan.day.listing;
      if (duplicate) markets[3].data.push({ ...markets[0].data[0] });
      else markets.pop();
    });
    assert.equal(requests.filter((r) => r.body.side === 'BUY').length, 0);
  }
});

test('an existing US_ETC holding with an entry signal is neither topped up nor liquidated', async () => {
  const { requests } = await run(threeMarketSession, undefined, undefined, {
    E: 'US_ETC',
    heldPrice: '105',
  });
  assert.deepEqual(
    requests.map((r) => [r.body.side, r.body.symbol]),
    [['BUY', 'A']],
  );
});

test('an unheld US_ETC listing needs no candle pages for a three-market buy', async () => {
  const { requests } = await run((fixture) => {
    threeMarketSession(fixture);
    const { markets } = fixture.plan.day.listing;
    markets[3].data.push({ ...markets[0].data[0], symbol: 'X' });
  });
  assert.deepEqual(
    requests.map((r) => r.body.side),
    ['SELL', 'BUY'],
  );
});

test('a late batch containing both a buy market and US_ETC still holds buys', async () => {
  const { requests, result } = await run(
    (fixture) => {
      threeMarketSession(fixture);
      fixture.plan.day.candlePages[0].batch.retrievedAt = '2025-09-30T12:31:00Z';
    },
    undefined,
    undefined,
    { E: 'US_ETC' },
  );
  assert.equal(requests.filter((r) => r.body.side === 'BUY').length, 0);
  assert.ok(result.some((r) => r.reason === 'scan_unconfirmed'));
});

test('only a timely proven lower top-up is sent when unknown shares contest the last slots', async () => {
  for (const [cutoff, feeBps] of [
    ['12:30:00', 5],
    ['12:30:00', 0],
    ['12:30:00.001', 0],
    [null, 0],
  ]) {
    const { requests, result } = await run(
      (fixture) => {
        fixture.plan.strategy = { ...fixture.plan.strategy, feeBps };
        threeMarketSession(fixture);
        const { day } = fixture.plan;
        fixture.plan.scanCompletedAt = cutoff && `2025-09-30T${cutoff}Z`;
        const market = day.listing.markets[0];
        for (const symbol of ['W', 'X', 'Y', 'Z']) market.data.push({ ...market.data[0], symbol });
      },
      undefined,
      undefined,
      { heldPrice: '102' },
    );
    if (cutoff === '12:30:00' && feeBps === 0) {
      assert.ok(
        result.some((r) => r.listingId === 'NYSE:A' && r.reason === 'allocation_unconfirmed'),
      );
      assert.deepEqual(
        requests.map((r) => [r.body.symbol, r.body.orderAmount]),
        [['E', '60.00']],
      );
    } else assert.deepEqual(requests, []);
  }
});

test('a failed higher-priority refresh cannot release its budget to a later buy', async () => {
  const { requests, result } = await run(
    (fixture) => {
      threeMarketSession(fixture);
      const { owner } = fixture;
      const refresh = owner.refresh;
      owner.refresh = (id) => {
        if (id === 'NYSE:A') throw new Error('snapshot unavailable');
        const check = refresh();
        check.snapshot.usdPower.data[0].cashBuyingPower = '200';
        return check;
      };
    },
    undefined,
    undefined,
    { heldPrice: '102' },
  );
  assert.equal(result[0].reason, 'refresh_failed');
  assert.deepEqual(requests, []);
});
