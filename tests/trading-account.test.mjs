import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { reconcileTradingAccount } from '../scripts/trading-account.ts';
import { startTradingConsole } from '../scripts/trading-console.ts';

const accountId = 'protected-identity';
const asOf = '2026-11-06T15:01:00Z';
const observation = (data) => ({ accountId, asOf, status: 'success', data });
const listingId = 'NASDAQ:DEMO';
function snapshot() {
  return {
    source: 'synthetic',
    cash: observation({ KRW: '200000', USD: '500' }),
    exchange: observation('1000.00'),
    krwPower: observation([{ currency: 'KRW', cashBuyingPower: '150000' }]),
    usdPower: observation([{ currency: 'USD', cashBuyingPower: '120.5000' }]),
    stocks: observation([
      { symbol: 'DEMO', market: 'NASDAQ', currency: 'USD' },
      { symbol: '001234', market: 'KOSPI', currency: 'KRW' },
    ]),
    holdings: observation([
      {
        items: [
          {
            symbol: 'DEMO',
            marketCountry: 'US',
            currency: 'USD',
            quantity: '10.00',
            marketValue: { amount: '200.00' },
          },
          {
            symbol: '001234',
            marketCountry: 'KR',
            currency: 'KRW',
            quantity: '1',
            marketValue: { amount: '100000' },
          },
        ],
      },
    ]),
    orders: observation([]),
    conditions: observation([]),
    lots: observation([]),
    approvals: observation([]),
  };
}

const reconcile = (data) =>
  reconcileTradingAccount(
    { accountId, asOf, snapshot: data },
    [{ listingId: 'NYSE:NEW', score: 1 }],
    0n,
  );

test('values both markets at one rate and allocates from cash buying power only', () => {
  const { summary, allocation } = reconcile(snapshot());
  assert.equal(summary.equityKrw, '1000000');
  assert.deepEqual(summary.cash, [
    { currency: 'KRW', total: '200000', available: '150000', difference: '50000' },
    { currency: 'USD', total: '500', available: '120.5', difference: '379.5' },
  ]);
  assert.deepEqual(
    summary.positions.map((p) => [p.listingId, p.valueKrw]),
    [
      [listingId, '200000'],
      ['KOSPI:001234', '100000'],
    ],
  );
  assert.equal(allocation.allocations[0].amountUsdCents, 12050n);
});

test('holds incomplete, mistimed or misidentified evidence without exposing foreign data', () => {
  for (const [change, reason] of [
    [
      (s) => {
        s.source = 'live';
      },
      'live_unverified',
    ],
    [
      (s) => {
        s.holdings.accountId = 'other';
      },
      'account_mismatch',
    ],
    [
      (s) => {
        s.exchange.asOf = '2026-11-06T15:00:59Z';
      },
      'time_mismatch',
    ],
    [
      (s) => {
        delete s.cash;
      },
      'missing_cash',
    ],
    [
      (s) => {
        delete s.cash.data.USD;
      },
      'invalid_amount',
    ],
    [
      (s) => {
        s.krwPower.data = [];
      },
      'missing_krwPower',
    ],
    [
      (s) => {
        s.usdPower.data[0].currency = 'KRW';
      },
      'missing_usdPower',
    ],
    [
      (s) => {
        s.holdings.status = 'partial';
      },
      'missing_holdings',
    ],
    [
      (s) => {
        s.conditions.page = { hasNext: true };
      },
      'missing_conditions',
    ],
    [
      (s) => {
        s.orders.omissions = [{}];
      },
      'missing_orders',
    ],
    [
      (s) => {
        s.stocks.data.push({ symbol: 'DEMO', market: 'NYSE', currency: 'USD' });
      },
      'listing_unknown',
    ],
    [
      (s) => {
        s.holdings.data[0].items[0].marketCountry = 'KR';
      },
      'listing_unknown',
    ],
    [
      (s) => {
        s.exchange.data = '0';
      },
      'invalid_amount',
    ],
    [
      (s) => {
        s.cash.data.USD = '0.001';
      },
      'invalid_precision',
    ],
    [
      (s) => {
        s.holdings.data[0].items.push(s.holdings.data[0].items[0]);
      },
      'duplicate_holding',
    ],
  ]) {
    const data = snapshot();
    change(data);
    const result = reconcile(data);
    assert.equal(result.allocation, null, reason);
    assert.deepEqual(result.summary, { blockedReason: reason });
  }
  const empty = snapshot();
  empty.holdings.data[0].items = [];
  assert.equal(reconcile(empty).summary.equityKrw, '700000');
});

function mixed() {
  const data = snapshot();
  data.lots.data = [
    { lotId: 'auto', listingId, origin: 'automatic', quantity: '2.125', disposed: '0' },
    { lotId: 'before', listingId, origin: 'manual', quantity: '7', disposed: '1' },
    { lotId: 'unclear', listingId, origin: 'unknown', quantity: '1.875', disposed: '0' },
  ];
  data.approvals.data = [{ lotId: 'before', listingId, quantity: '3' }];
  return data;
}

test('accounts for disposals against the approved lot and never transfers authority to a manual top-up', () => {
  const data = mixed();
  const positions = () => reconcile(data).summary.positions;
  assert.deepEqual(positions()[0], {
    listingId,
    quantity: '10',
    valueKrw: '200000',
    automatic: '2.125',
    manual: '6',
    approvedManual: '2',
    unattributed: '1.875',
    reserved: '0',
    sellable: '4.125',
  });
  assert.equal(positions()[1].sellable, '0');
  data.lots.data.push({ lotId: 'new', listingId, origin: 'manual', quantity: '1', disposed: '0' });
  data.holdings.data[0].items[0].quantity = '11';
  assert.equal(positions()[0].manual, '7');
  assert.equal(positions()[0].sellable, '4.125');
  data.approvals.data[0].listingId = 'NYSE:DEMO';
  assert.equal(positions()[0].sellable, '2.125');
  data.holdings.data[0].items[0].quantity = '10';
  assert.equal(positions()[0].sellable, '0');
  assert.equal(positions()[0].unattributed, '10');
  data.lots.data[3].lotId = 'auto';
  assert.equal(reconcile(data).summary.blockedReason, 'invalid_lot');
});

function triggered(side) {
  const data = mixed();
  data.orders.data = [
    {
      orderId: 'private-order',
      symbol: 'DEMO',
      currency: 'USD',
      side,
      status: 'PARTIAL_FILLED',
      quantity: '3',
      execution: { filledQuantity: '1.25', filledAmount: '25' },
    },
  ];
  data.conditions.data = [
    {
      conditionalOrderId: 'private-condition',
      symbol: 'DEMO',
      market: 'US',
      type: 'SINGLE',
      status: 'ORDERED',
      quantity: '3',
      first: { status: 'ORDERED', orderSide: side, triggeredOrderId: 'private-order' },
    },
  ];
  return data;
}

test('retains pending sale exposure and reserves only the unfilled shares once across a trigger', () => {
  const data = triggered('SELL');
  const waiting = structuredClone(data.conditions.data[0]);
  Object.assign(waiting, {
    conditionalOrderId: 'watch',
    status: 'WATCHING',
    quantity: '0.125',
    first: { status: 'WATCHING', orderSide: 'SELL' },
  });
  data.conditions.data.push(waiting);
  const { summary, allocation } = reconcile(data);
  assert.equal(summary.positions[0].reserved, '1.875');
  assert.equal(summary.positions[0].sellable, '2.25');
  assert.equal(summary.equityKrw, '1000000');
  assert.equal(allocation.allocations[0].amountUsdCents, 12050n);
  assert.equal(summary.orders.length, 2);
  assert.equal(summary.orders[0].kind, 'triggered');
  data.orders.data[0].status = 'PENDING_CANCEL';
  assert.equal(reconcile(data).summary.positions[0].sellable, '2.25');
  waiting.quantity = '4';
  assert.equal(reconcile(data).summary.positions[0].sellable, '0');
});

test('passes only outstanding buy principal and fees to allocation, keeping already withheld USD intact', () => {
  const data = triggered('BUY');
  const order = data.orders.data[0];
  order.orderAmount = '60';
  order.buyHold = { fee: '0.10', deductedFromAvailable: true };
  data.conditions.data.push({
    conditionalOrderId: 'wait',
    type: 'SINGLE',
    symbol: 'DEMO',
    market: 'US',
    status: 'WATCHING',
    quantity: '1',
    first: { status: 'WATCHING', orderSide: 'BUY' },
    buyHold: { remainingPrincipal: '10', fee: '0.40', deductedFromAvailable: false },
  });
  const { summary, allocation } = reconcile(data);
  assert.equal(summary.equityKrw, '1000000');
  assert.equal(summary.orders.length, 2);
  assert.equal(allocation.allocations[0].amountUsdCents, 11010n);
  assert.equal(allocation.remainingUsdCents, 34440n);
  assert.equal(summary.orders[0].remaining, '35');
  order.buyHold.deductedFromAvailable = false;
  assert.equal(reconcile(data).allocation.allocations[0].amountUsdCents, 12050n - 3510n - 1040n);
  order.execution = { filledQuantity: '3', filledAmount: '60' };
  order.status = 'FILLED';
  delete order.buyHold;
  assert.equal(reconcile(data).allocation.allocations[0].amountUsdCents, 11010n);
});

test('an unresolved trigger on either side prevents every buy regardless of listing or matching quantities', () => {
  for (const side of ['BUY', 'SELL']) {
    for (const change of [
      (c) => {
        delete c.first.triggeredOrderId;
      },
      (c) => {
        c.first.triggeredOrderId = 'other';
      },
      (c) => {
        c.first.orderSide = side === 'BUY' ? 'SELL' : 'BUY';
      },
      (c) => {
        c.first.status = 'WATCHING';
      },
      (c) => {
        c.status = 'ORDERING';
      },
      (c) => {
        c.symbol = '001234';
        c.market = 'KR';
      },
      (c, data) => {
        data.conditions.data.push({ ...c, conditionalOrderId: 'duplicate-link' });
      },
    ]) {
      const data = triggered(side);
      change(data.conditions.data[0], data);
      const result = reconcile(data);
      assert.equal(result.allocation, null);
      assert.equal(result.summary.blockedReason, 'unresolved_condition');
    }
  }
});

async function login(origin, password) {
  const response = await fetch(`${origin}/session`, {
    method: 'POST',
    headers: { origin },
    redirect: 'manual',
    body: new URLSearchParams({ password }),
  });
  assert.equal(response.status, 303);
  return { cookie: response.headers.get('set-cookie').split(';')[0] };
}

test('only the protected paper console shows matched lot authority and reports missing evidence', async (t) => {
  const passphrase = randomBytes(24).toString('hex');
  const state = {
    accountId,
    accountLabel: 'same-alias',
    mode: 'paper',
    strategyVersion: 'v1',
    approvedStrategyVersion: 'v1',
    restrictions: [],
    supervision: 'not_required',
    account: { asOf, snapshot: triggered('SELL') },
  };
  const server = await startTradingConsole({
    passphrase,
    approvedAccountId: accountId,
    readStatus: () => state,
  });
  t.after(() => server[Symbol.asyncDispose]());
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${origin}/status`)).status, 401);
  const headers = await login(origin, passphrase);
  const status = async () => (await fetch(`${origin}/status`, { headers })).json();
  const page = async () => (await fetch(origin, { headers })).text();
  state.account.snapshot.cash.proof = {
    field: 'cash',
    accountId,
    effectiveAt: asOf,
    reference: 'private-source',
    complete: true,
  };
  const json = await status();
  assert.equal(json.account.verification.liveVerified, false);
  assert.equal(json.account.verification.unconfirmed.includes('cash'), false);
  assert.ok(json.account.verification.unconfirmed.includes('exchange'));
  assert.equal(json.account.positions[0].sellable, '2.375');
  assert.equal(json.liveOrders, false);
  const html = await page();
  for (const value of [
    '실계좌 검증 전',
    '조회 승인 근거 미확인',
    '환율 미확인',
    '자동매도 가능',
    '2.375주',
    'NASDAQ:DEMO',
    '1000000원',
    '120.5',
    '발동',
    '1.75주',
    '귀속 미확인',
  ])
    assert.ok(html.includes(value), value);
  assert.doesNotMatch(
    html + JSON.stringify(json),
    /protected-identity|private-order|private-condition|private-source|unclear/,
  );
  state.account.snapshot.cash.accountId = 'same-alias';
  assert.deepEqual((await status()).account, { blockedReason: 'account_mismatch' });
  assert.doesNotMatch(await page(), /DEMO|1000000/);
  delete state.account.snapshot.cash;
  assert.match(await page(), /총현금.*미확인/);
  state.account.snapshot.conditions.page = { hasNext: true };
  const missing = await page();
  assert.match(missing, /총현금 미확인/);
  assert.match(missing, /조건 주문 미확인/);
  assert.doesNotMatch(missing, /DEMO|1000000/);
  state.mode = 'supervised';
  assert.deepEqual((await status()).account, { blockedReason: 'live_unverified' });
});

test('combines unfiltered synthetic CLI results with separate account, time and reservation evidence', () => {
  function query(...args) {
    const result = spawnSync(process.execPath, ['tests/toss-agent-cli.mjs', 'success', ...args], {
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    return { ...JSON.parse(result.stdout), asOf, accountId };
  }
  const data = snapshot();
  const holdings = query('holdings');
  data.holdings = holdings;
  data.stocks = query('stock', 'DEMO');
  data.krwPower = query('buying-power', 'KRW');
  data.usdPower = query('buying-power', 'USD');
  data.orders = query('orders', 'OPEN');
  data.conditions = query('conditional-orders', 'OPEN');
  assert.equal(reconcile(data).summary.blockedReason, 'missing_buy_hold');
  data.orders.data[0].buyHold = { remainingPrincipal: '25', fee: '0', deductedFromAvailable: true };
  const { summary, allocation } = reconcile(data);
  assert.equal(summary.equityKrw, '725000');
  assert.equal(summary.positions[0].reserved, '0.125');
  assert.equal(allocation.allocations[0].amountUsdCents, 11600n);
  const conditions = data.conditions;
  data.conditions = { ...conditions, page: undefined };
  assert.equal(reconcile(data).summary.blockedReason, 'missing_conditions');
  data.conditions = conditions;
  data.holdings = query('holdings', 'DEMO');
  assert.equal(reconcile(data).summary.blockedReason, 'missing_holdings');
  data.holdings = holdings;
  data.orders = query('orders', 'CLOSED');
  assert.equal(reconcile(data).summary.blockedReason, 'missing_orders');
});

test('standalone console lets an operator inspect the synthetic reconciliation without a provider', {
  timeout: 5000,
}, async (t) => {
  const child = spawn(process.execPath, ['scripts/trading-console.ts'], { env: {} });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  const password = randomBytes(24).toString('hex');
  const lines = createInterface({ input: child.stdout });
  child.stdin.end(`${password}\n`);
  const { value: origin } = await lines[Symbol.asyncIterator]().next();
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const headers = await login(origin, password);
  const { account } = await (await fetch(`${origin}/status`, { headers })).json();
  assert.equal(account.positions[0].sellable, '2.5');
  assert.equal(account.positions[0].reserved, '0.5');
});

test('inconsistent fills or zero valuation cannot free buying or selling capacity', () => {
  for (const change of [
    (s) => {
      s.orders.data[0].quantity = '2';
    },
    (s) => {
      s.orders.data[0].status = 'PENDING';
    },
    (s) => {
      s.orders.data[0].execution.filledQuantity = '0';
    },
    (s) => {
      s.holdings.data[0].items[0].marketValue.amount = '0';
    },
    (s) => {
      s.holdings.data[0].items[0].quantity = '0';
    },
  ]) {
    const data = triggered('SELL');
    change(data);
    assert.equal(reconcile(data).allocation, null);
  }
  const data = triggered('BUY');
  Object.assign(data.orders.data[0], { orderAmount: '60', status: 'FILLED' });
  assert.equal(reconcile(data).allocation, null);
});

test('rejects buying power or filtered evidence presented as complete account data', () => {
  const power = { provider: 'tossinvest', endpoint: '/api/v1/buying-power', currency: 'USD' };
  for (const [key, source] of [
    ['cash', power],
    ['cash', { endpoint: '/api/v1/holdings' }],
    ['exchange', { endpoint: '/api/v1/exchange-rate' }],
    ['stocks', { endpoint: '/api/v1/holdings' }],
    ['approvals', { endpoint: '/api/v1/orders' }],
    ['exchange', power],
    ['krwPower', power],
    ['usdPower', { ...power, endpoint: '/api/v1/holdings' }],
    ['usdPower', { ...power, provider: 'other' }],
    ['holdings', { endpoint: '/api/v1/holdings', provider: 'other' }],
    ['conditions', { endpoint: '/api/v1/conditional-orders', status: 'OPEN', symbol: 'DEMO' }],
  ]) {
    const data = snapshot();
    data[key].source = source;
    const result = reconcile(data);
    assert.equal(result.summary.blockedReason, `missing_${key}`, key);
    assert.equal(result.allocation, null);
  }
});

test('reports every missing input without disclosing balances or approving a different account', () => {
  const data = snapshot();
  delete data.cash;
  data.exchange.status = 'partial';
  data.conditions.page = { hasNext: true };
  const result = reconcile(data);
  assert.equal(result.allocation, null);
  assert.deepEqual(result.summary, {
    blockedReason: 'missing_cash',
    missing: ['cash', 'exchange', 'conditions'],
  });
  data.orders.accountId = 'other';
  assert.deepEqual(reconcile(data).summary, { blockedReason: 'account_mismatch' });
});

test('checks separate read approval and source evidence without granting trading authority', () => {
  const data = mixed();
  const original = reconcile(data);
  const fields = [
    'cash',
    'exchange',
    'krwPower',
    'usdPower',
    'stocks',
    'holdings',
    'orders',
    'conditions',
    'lots',
    'approvals',
  ];
  assert.deepEqual(original.summary.verification, {
    liveVerified: false,
    approvalMatched: false,
    unconfirmed: fields,
  });
  data.verificationApproval = {
    purpose: 'read_only_reconciliation',
    accountId,
    asOf,
    approvedAt: '2026-11-06T14:59:00Z',
    reference: 'private-authorization',
    fields,
  };
  for (const field of fields) {
    data[field].proof = {
      field,
      accountId,
      effectiveAt: asOf,
      complete: true,
      reference: 'private-source',
    };
  }
  const checked = reconcile(data);
  assert.deepEqual(checked.summary.verification, {
    liveVerified: false,
    approvalMatched: true,
    unconfirmed: [],
  });
  assert.deepEqual(checked.allocation, original.allocation);
  assert.deepEqual(checked.summary.positions, original.summary.positions);
  assert.doesNotMatch(JSON.stringify(checked.summary), /private-|protected-identity/);
  for (const change of [
    { accountId: 'same-alias' },
    { purpose: 'sell' },
    { asOf: '2026-11-06T15:00:00Z' },
    { approvedAt: '2026-11-06T15:01:00.000001Z' },
    { fields: fields.slice(1) },
    { fields: ['exchange', ...fields.slice(1)] },
    { reference: ' ' },
  ]) {
    const attempt = { ...data, verificationApproval: { ...data.verificationApproval, ...change } };
    assert.equal(reconcile(attempt).summary.verification.approvalMatched, false);
  }
  data.cash.proof = data.usdPower.proof;
  data.exchange.proof.effectiveAt = '2026-11-06T15:00:00Z';
  data.orders.proof.complete = false;
  data.lots.proof.accountId = 'other';
  data.holdings.proof.reference = '';
  assert.deepEqual(reconcile(data).summary.verification.unconfirmed, [
    'cash',
    'exchange',
    'holdings',
    'orders',
    'lots',
  ]);
  data.source = 'live';
  assert.deepEqual(reconcile(data), {
    summary: { blockedReason: 'live_unverified' },
    allocation: null,
  });
});

test('lists missing currency amounts together with incomplete observations', () => {
  const data = snapshot();
  delete data.cash.data.USD;
  delete data.usdPower.data[0].cashBuyingPower;
  delete data.exchange;
  const result = reconcile(data);
  assert.equal(result.allocation, null);
  assert.deepEqual(result.summary.missing, ['cash', 'exchange', 'usdPower']);
  const other = snapshot();
  delete other.cash.data.KRW;
  delete other.krwPower.data[0].cashBuyingPower;
  assert.deepEqual(reconcile(other).summary.missing, ['cash', 'krwPower']);
});

test('a present page must explicitly confirm that collection is complete', () => {
  const data = snapshot();
  data.orders.page = {};
  assert.deepEqual(reconcile(data), {
    summary: { blockedReason: 'missing_orders' },
    allocation: null,
  });
  data.orders.page.hasNext = false;
  assert.equal(reconcile(data).summary.equityKrw, '1000000');
});
