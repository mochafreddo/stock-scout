import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runFreshCli } from './toss-cli-helper.mjs';

const runner = fileURLToPath(new URL('./toss-mock-order.mjs', import.meta.url));
const orderId = 'mock-order-42';
const session = { opensAt: '2026-12-04T14:30:00Z', closesAt: '2026-12-04T21:00:00Z' };
const earlyClose = { opensAt: '2026-11-27T14:30:00Z', closesAt: '2026-11-27T18:00:00Z' };
const buy = {
  market: 'US',
  currency: 'USD',
  symbol: 'AAPL',
  side: 'BUY',
  orderType: 'MARKET',
  orderAmount: '100.50',
  clientOrderId: 'mock-client-42',
  session,
  now: session.opensAt,
};

function reply(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

function replyError(response, status, code) {
  reply(response, status, { error: { requestId: 'synthetic-request', code, message: code } });
}

function accept(response) {
  reply(response, 200, { result: { orderId } });
}

async function submit(input, respond = accept, portArg = String) {
  const requests = [];
  await using server = createServer(async (request, response) => {
    const body = await text(request);
    requests.push({
      method: request.method,
      path: request.url,
      account: request.headers['x-tossinvest-account'],
      authorization: request.headers.authorization,
      contentType: request.headers['content-type'],
      body: body ? JSON.parse(body) : null,
    });
    respond(response, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const result = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [runner, portArg(port), JSON.stringify(input)],
      { env: {}, timeout: 8000 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(error);
          return;
        }
        resolve({ exitCode: error?.code ?? 0, stdout, stderr });
      },
    );
  });
  assert.equal(result.stderr, '');
  return { exitCode: result.exitCode, json: JSON.parse(result.stdout), requests };
}

function createRequest(body) {
  return {
    method: 'POST',
    path: '/api/v1/orders',
    account: 'synthetic-account',
    authorization: 'Bearer synthetic-token',
    contentType: 'application/json',
    body,
  };
}

test('a US market buy sends one USD amount order and returns its receipt', async () => {
  const result = await submit(buy);
  assert.deepEqual(result, {
    exitCode: 0,
    json: { status: 'accepted', orderId },
    requests: [
      createRequest({
        symbol: 'AAPL',
        side: 'BUY',
        orderType: 'MARKET',
        orderAmount: '100.50',
        clientOrderId: 'mock-client-42',
      }),
    ],
  });
});

const invalid = { exitCode: 1, json: { status: 'invalid_input' }, requests: [] };

test('amount buys validate the input and the inclusive cutoff on normal and early-close days', async () => {
  for (const change of [
    ...[null, 10, '0.000', '-1', '1e2', '.5', '1\n', '9'.repeat(31)].map((orderAmount) => ({
      orderAmount,
    })),
    { quantity: '1' },
    { market: 'KR' },
    { currency: 'KRW' },
    { orderType: 'LIMIT' },
    { price: '100' },
    { clientOrderId: '' },
    { clientOrderId: 'x'.repeat(37) },
    { symbol: '005930' },
    { account: 'different-account' },
    { now: 'invalid' },
    { session: { opensAt: session.closesAt, closesAt: session.opensAt } },
    { now: '2026-12-04T14:29:59.999999Z' },
    { now: '2026-12-04T20:00:00.000001Z' },
    { now: '2026-11-27T17:00:00.001Z', session: earlyClose },
    { now: '2026-11-27T18:00:00Z', session: earlyClose },
  ]) {
    assert.deepEqual(await submit({ ...buy, ...change }), invalid, JSON.stringify(change));
  }
  for (const [window, now] of [
    [session, '2026-12-04T20:00:00Z'],
    [earlyClose, '2026-11-27T12:00:00-05:00'],
  ]) {
    const result = await submit({ ...buy, session: window, now });
    assert.equal(result.exitCode, 0);
    assert.equal(result.json.orderId, orderId);
    assert.equal(result.requests.length, 1);
  }
  assert.deepEqual(await submit(buy, accept, (port) => `http://127.0.0.1:${port}`), invalid);
});

test('unconfirmed orders and explicit rejections never trigger a second submission', async () => {
  const cases = [
    ['disconnect', (response) => response.destroy(), 'acceptance_unknown'],
    [
      'redirect',
      (response) => reply(response, 307, {}, { location: '/redirected' }),
      'acceptance_unknown',
    ],
    ['misdirected', (response) => reply(response, 421, {}), 'acceptance_unknown'],
    ['expired-token', (response) => replyError(response, 401, 'expired-token'), 'rejected'],
    ['limited', (response) => replyError(response, 429, 'rate-limit-exceeded'), 'rejected'],
    [
      'server failure',
      (response) => replyError(response, 500, 'internal-error'),
      'acceptance_unknown',
    ],
    [
      'in progress',
      (response) => replyError(response, 409, 'request-in-progress'),
      'acceptance_unknown',
    ],
    [
      'opposite pending order',
      (response) => replyError(response, 409, 'opposite-pending-order-exists'),
      'rejected',
    ],
    [
      'key conflict',
      (response) => replyError(response, 422, 'idempotency-key-conflict'),
      'rejected',
    ],
    ['missing receipt', (response) => reply(response, 200, { result: {} }), 'acceptance_unknown'],
    [
      'contradictory receipt',
      (response) => reply(response, 200, { result: { orderId }, error: {} }),
      'acceptance_unknown',
    ],
  ];
  for (const [name, respond, status] of cases) {
    const result = await submit(buy, respond);
    assert.equal(result.exitCode, 1, name);
    assert.deepEqual(result.json, { status }, name);
    assert.equal(result.requests.length, 1, name);
    assert.equal(result.requests[0].method, 'POST', name);
  }
});

const { orderAmount: _orderAmount, ...baseOrder } = buy;
const sell = { ...baseOrder, side: 'SELL', quantity: '2' };

test('integer and fractional sells transmit shares once and use their own closing boundaries', async () => {
  for (const [window, integerBeforeClose, regularClose, fractionalCutoff, afterCutoff] of [
    [
      session,
      '2026-12-04T20:59:59.999999Z',
      '2026-12-04T21:00:00Z',
      '2026-12-04T20:00:00Z',
      '2026-12-04T20:00:00.000001Z',
    ],
    [
      earlyClose,
      '2026-11-27T17:59:59.999999Z',
      '2026-11-27T18:00:00Z',
      '2026-11-27T17:00:00Z',
      '2026-11-27T17:00:00.000001Z',
    ],
  ]) {
    for (const [quantity, now] of [
      ['2', integerBeforeClose],
      ['2.000000', integerBeforeClose],
      ['0.123456', fractionalCutoff],
    ]) {
      assert.deepEqual(await submit({ ...sell, quantity, session: window, now }), {
        exitCode: 0,
        json: { status: 'accepted', orderId },
        requests: [
          createRequest({
            symbol: 'AAPL',
            side: 'SELL',
            orderType: 'MARKET',
            quantity,
            clientOrderId: 'mock-client-42',
          }),
        ],
      });
    }
    assert.deepEqual(await submit({ ...sell, session: window, now: regularClose }), invalid);
    assert.deepEqual(
      await submit({ ...sell, quantity: '0.123456', session: window, now: afterCutoff }),
      invalid,
    );
  }

  for (const quantity of [undefined, 2, '0', '-1', '0.1234567', '2.0000000']) {
    assert.deepEqual(await submit({ ...sell, quantity }), invalid);
  }
  assert.deepEqual(await submit({ ...sell, orderAmount: '10' }), invalid);
  assert.deepEqual(await submit({ ...sell, quantity: undefined, orderAmount: '10' }), invalid);

  const lost = await submit(sell, (response) => response.destroy());
  assert.equal(lost.exitCode, 1);
  assert.deepEqual(lost.json, { status: 'acceptance_unknown' });
  assert.equal(lost.requests.length, 1);
  assert.equal(lost.requests[0].body.quantity, '2');
});

const detailBuy = { ...buy, lookupDetail: true };

function orderDetail(id, status, filledQuantity) {
  return {
    result: {
      orderId: id,
      symbol: 'AAPL',
      side: 'BUY',
      orderType: 'MARKET',
      timeInForce: 'DAY',
      status,
      price: null,
      quantity: '2',
      orderAmount: '100.50',
      currency: 'USD',
      orderedAt: '2026-12-04T14:30:00Z',
      canceledAt: null,
      execution: {
        filledQuantity,
        averageFilledPrice: filledQuantity === '0' ? null : '50.00',
        filledAmount: null,
        commission: null,
        tax: null,
        filledAt: null,
        settlementDate: null,
      },
    },
  };
}

test('accepted orders look up the same account and opaque order ID to report execution separately', async () => {
  const opaqueId = 'mock/order?42';
  for (const [status, filledQuantity] of [
    ['PENDING', '0'],
    ['PARTIAL_FILLED', '0.123400'],
    ['FILLED', '2'],
    ['REJECTED', '0'],
    ['NEW_PROVIDER_STATUS', '0'],
  ]) {
    const result = await submit(detailBuy, (response, count) => {
      if (count === 1) reply(response, 200, { result: { orderId: opaqueId } });
      else reply(response, 200, orderDetail(opaqueId, status, filledQuantity));
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json, {
      status: 'accepted',
      orderId: opaqueId,
      detail: { status, filledQuantity },
    });
    assert.equal(result.requests.length, 2);
    assert.equal(result.requests[0].method, 'POST');
    assert.deepEqual(result.requests[1], {
      method: 'GET',
      path: '/api/v1/orders/mock%2Forder%3F42',
      account: result.requests[0].account,
      authorization: result.requests[0].authorization,
      contentType: undefined,
      body: null,
    });
  }
});

test('detail failures preserve the receipt and unconfirmed submissions never look up another order', async () => {
  for (const fail of [
    (response) => response.destroy(),
    (response) => reply(response, 302, {}, { location: '/other-order' }),
    (response) => replyError(response, 500, 'internal-error'),
    (response) => reply(response, 200, orderDetail('different-order', 'FILLED', '2')),
    (response) => reply(response, 200, orderDetail(orderId, 'FILLED', '-2')),
    (response) => reply(response, 200, orderDetail(orderId, '', '2')),
  ]) {
    const result = await submit(detailBuy, (response, count) => {
      if (count === 1) accept(response);
      else fail(response);
    });
    assert.equal(result.exitCode, 2);
    assert.deepEqual(result.json, { status: 'accepted', orderId, detail: null });
    assert.deepEqual(
      result.requests.map(({ method, path }) => [method, path]),
      [
        ['POST', '/api/v1/orders'],
        ['GET', '/api/v1/orders/mock-order-42'],
      ],
    );
  }

  const lost = await submit(detailBuy, (response) => response.destroy());
  assert.equal(lost.exitCode, 1);
  assert.deepEqual(lost.json, { status: 'acceptance_unknown' });
  assert.deepEqual(
    lost.requests.map(({ method }) => method),
    ['POST'],
  );
});

test('the public CLI keeps the offline order draft and rejects submission without HTTP', async () => {
  const help = await runFreshCli([], ['--help']);
  assert.equal(help.status, 0);
  const commands = help.out.data.commands.map(({ name }) => name);
  assert.ok(commands.includes('order-draft'));
  for (const command of ['order-submit', 'toss-mock-order']) {
    assert.ok(!commands.includes(command));
    const result = await runFreshCli([], [command]);
    assert.equal(result.status, 1);
    assert.equal(result.out.error.code, 'INPUT_INVALID');
    assert.deepEqual(result.requests, []);
  }
});
