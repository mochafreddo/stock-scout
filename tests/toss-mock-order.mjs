import { request } from 'node:http';
import {
  laterThan,
  nonnegativeDecimal,
  positiveDecimal,
  record,
  symbolPattern,
  validTime,
} from '../scripts/toss-values.ts';

const ordersPath = '/api/v1/orders';
const requestHeaders = {
  authorization: 'Bearer synthetic-token',
  'X-Tossinvest-Account': 'synthetic-account',
};

function orderBody(input) {
  if (!record(input)) return;
  const {
    clientOrderId,
    currency,
    market,
    now,
    orderAmount,
    orderType,
    quantity,
    session,
    side,
    symbol,
  } = input;
  const allowed = [
    'clientOrderId',
    'currency',
    'lookupDetail',
    'market',
    'now',
    'orderAmount',
    'orderType',
    'quantity',
    'session',
    'side',
    'symbol',
  ];
  if (
    Object.keys(input).some((key) => !allowed.includes(key)) ||
    market !== 'US' ||
    currency !== 'USD' ||
    (Object.hasOwn(input, 'lookupDetail') && typeof input.lookupDetail !== 'boolean') ||
    (side !== 'BUY' && side !== 'SELL') ||
    orderType !== 'MARKET' ||
    typeof symbol !== 'string' ||
    !/^[A-Za-z]/.test(symbol) ||
    !symbolPattern.test(symbol) ||
    typeof clientOrderId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,36}$/.test(clientOrderId) ||
    !record(session)
  )
    return;

  const buying = side === 'BUY';
  if (Object.hasOwn(input, buying ? 'quantity' : 'orderAmount')) return;
  const size = buying ? orderAmount : quantity;
  if (!positiveDecimal(size)) return;
  const fraction = buying ? '' : (size.split('.')[1] ?? '');
  if (fraction.length > 6) return;

  const { opensAt, closesAt } = session;
  if (!validTime(now) || !validTime(opensAt) || !validTime(closesAt)) return;
  if (laterThan(opensAt, now) || !laterThan(closesAt, now)) return;
  if ((buying || /[1-9]/.test(fraction)) && laterThan(now, closesAt, -3600)) return;

  return { symbol, side, orderType, clientOrderId, ...(buying ? { orderAmount } : { quantity }) };
}

async function callMock(port, path, order) {
  const body = JSON.stringify(order);
  const headers = order
    ? { ...requestHeaders, 'content-type': 'application/json' }
    : requestHeaders;
  const response = await new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: order ? 'POST' : 'GET',
        headers,
        agent: false,
        signal: AbortSignal.timeout(3000),
      },
      resolve,
    );
    outgoing.once('error', reject);
    outgoing.end(body);
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 65536) throw new Error('Mock response is too large');
    chunks.push(chunk);
  }
  return {
    status: response.statusCode,
    payload: JSON.parse(Buffer.concat(chunks).toString()),
  };
}

function parseInput(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function resultRecord(status, payload) {
  if (status === 200 && record(payload) && !('error' in payload) && record(payload.result)) {
    return payload.result;
  }
}

async function orderDetail(port, orderId) {
  try {
    const { status, payload } = await callMock(
      port,
      `${ordersPath}/${encodeURIComponent(orderId)}`,
    );
    const order = resultRecord(status, payload);
    if (
      order?.orderId === orderId &&
      typeof order.status === 'string' &&
      order.status.trim() &&
      record(order.execution) &&
      nonnegativeDecimal(order.execution.filledQuantity)
    )
      return { status: order.status, filledQuantity: order.execution.filledQuantity };
  } catch {
    return null;
  }
  return null;
}

async function submit(port, input) {
  const order = orderBody(input);
  if (!order || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    return { status: 'invalid_input' };
  }
  try {
    const { status, payload } = await callMock(Number(port), ordersPath, order);
    const orderId = resultRecord(status, payload)?.orderId;
    if (typeof orderId === 'string' && orderId.trim()) {
      const receipt = { status: 'accepted', orderId };
      if (!input.lookupDetail) return receipt;
      return { ...receipt, detail: await orderDetail(Number(port), orderId) };
    }
    const code =
      record(payload) && !('result' in payload) && record(payload.error)
        ? payload.error.code
        : undefined;
    if (
      typeof code === 'string' &&
      code.trim() &&
      ([400, 401, 403, 422, 429].includes(status) ||
        (status === 409 && code === 'opposite-pending-order-exists'))
    )
      return { status: 'rejected' };
  } catch {
    return { status: 'acceptance_unknown' };
  }
  return { status: 'acceptance_unknown' };
}

const [port, input] = process.argv.slice(2);
const result = await submit(port, parseInput(input));
console.log(JSON.stringify(result));
process.exitCode = result.status === 'accepted' ? (result.detail === null ? 2 : 0) : 1;
