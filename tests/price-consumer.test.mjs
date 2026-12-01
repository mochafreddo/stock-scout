import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fixture, runCli } from './toss-cli-helper.mjs';

const reportAsOf = '2026-11-06T15:45:00Z';

const priceRow = {
  symbol: 'DEMO',
  lastPrice: '0.000',
  currency: 'USD',
  priceAge: { thresholdSeconds: 900 },
};

function runConsumer(input) {
  return spawnSync(process.execPath, ['examples/price-consumer.mjs', reportAsOf], {
    input,
    encoding: 'utf8',
    timeout: 10000,
    env: { PATH: process.env.PATH },
  });
}

async function consume(t, timestamp, threshold) {
  const f = fixture();
  t.after(f.close);
  const row = {
    symbol: 'DEMO',
    lastPrice: '10.0100',
    currency: 'USD',
    ...(timestamp === undefined ? {} : { timestamp }),
  };
  const query = await runCli(
    f,
    [{ body: { result: [row] }, freezeAt: '2026-11-06T15:40:00Z' }],
    ['prices', 'DEMO', ...(threshold === undefined ? [] : [`staleAfterSeconds=${threshold}`])],
    { TEST_CLOCK_START: String(Date.parse('2026-11-06T15:40:00Z')) },
  );
  assert.equal(query.status, 0, query.stderr);
  assert.equal(query.requests.filter((r) => r.path === '/api/v1/prices').length, 1);
  const result = runConsumer(query.stdout);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.query, JSON.parse(query.stdout));
  assert.equal(output.report.asOf, reportAsOf);
  return output;
}

test('consumer recalculates elapsed time at the report instant and preserves the query', async (t) => {
  const output = await consume(t, '2026-11-06T15:29:59Z');
  assert.equal(output.query.data[0].priceAge.exceedsThreshold, false);
  assert.deepEqual(output.report.prices, [
    {
      symbol: 'DEMO',
      lastPrice: '10.0100',
      currency: 'USD',
      timestamp: '2026-11-06T15:29:59Z',
      classification: 'reference_price',
      priceAge: { seconds: 901, thresholdSeconds: 900, exceedsThreshold: true },
    },
  ]);
});

for (const [name, timestamp, threshold, seconds, classification] of [
  ['below default', '2026-11-06T15:30:01Z', undefined, 899, 'within_threshold'],
  ['equal default', '2026-11-06T15:30:00Z', undefined, 900, 'within_threshold'],
  ['custom threshold', '2026-11-06T15:39:59Z', 300, 301, 'reference_price'],
  ['equal custom threshold', '2026-11-06T15:40:00Z', 300, 300, 'within_threshold'],
  [
    'fraction above threshold',
    '2026-11-06T15:29:59.999999999Z',
    undefined,
    900.000000001,
    'reference_price',
  ],
  ['zero threshold', '2026-11-06T15:45:00Z', 0, 0, 'within_threshold'],
]) {
  test(`consumer classifies ${name}`, async (t) => {
    const output = await consume(t, timestamp, threshold);
    assert.deepEqual(output.report.prices[0].priceAge, {
      seconds,
      thresholdSeconds: threshold ?? 900,
      exceedsThreshold: classification === 'reference_price',
    });
    assert.equal(output.report.prices[0].classification, classification);
  });
}

for (const [name, timestamp, reason] of [
  ['missing', undefined, 'timestamp_missing'],
  ['null', null, 'timestamp_null'],
  ['future', '2026-11-06T15:45:00.000000001Z', 'timestamp_future'],
]) {
  test(`consumer separates ${name} source time from reference prices`, async (t) => {
    const output = await consume(t, timestamp);
    const price = output.report.prices[0];
    assert.equal(price.classification, 'timestamp_unknown');
    assert.equal(Object.hasOwn(price, 'timestamp'), name !== 'missing');
    assert.equal(price.timestamp, timestamp);
    assert.deepEqual(price.priceAge, {
      seconds: null,
      thresholdSeconds: 900,
      exceedsThreshold: null,
      unavailableReason: reason,
    });
  });
}

test('price consumer diagnoses malformed input without echoing it', async (t) => {
  for (const [label, input, diagnostic] of [
    ['malformed JSON', '{"version":synthetic-private-price}', 'Expected JSON on stdin'],
    [
      'wrong version',
      '{"version":"synthetic-private-price"}',
      'Expected a usable prices CLI response',
    ],
    ['null response', 'null', 'Expected a usable prices CLI response'],
    [
      'null price row',
      '{"version":1,"status":"success","omissions":[],"source":{"endpoint":"/api/v1/prices"},"data":[null]}',
      'Expected a price row with a symbol, nonnegative decimal price and currency',
    ],
  ]) {
    await t.test(label, () => {
      const result = runConsumer(input);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, `${diagnostic}\n`);
    });
  }
});

test('consumer rejects an invalid report instant and a failed query', () => {
  for (const [args, input] of [
    [[], '{}'],
    [['not-a-time'], '{}'],
    [[reportAsOf], '{"version":1,"status":"error","data":[]}'],
  ]) {
    const result = spawnSync(process.execPath, ['examples/price-consumer.mjs', ...args], {
      input,
      encoding: 'utf8',
      timeout: 10000,
      env: { PATH: process.env.PATH },
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    if (args[0] === reportAsOf)
      assert.equal(result.stderr, 'Expected a usable prices CLI response\n');
    else assert.match(result.stderr, /Usage: node examples\/price-consumer\.mjs/);
  }
});

test('consumer rejects missing or malformed price fields before emitting any analysis', async (t) => {
  const query = {
    version: 1,
    status: 'success',
    omissions: [],
    source: { endpoint: '/api/v1/prices' },
  };
  for (const [field, value] of [
    ['symbol', undefined],
    ['lastPrice', undefined],
    ['currency', undefined],
    ['symbol', 42],
    ['symbol', 'A/B'],
    ['lastPrice', '-0.01'],
    ['lastPrice', 10],
    ['currency', 'usd'],
    ['currency', ['USD']],
  ]) {
    await t.test(`${field}=${JSON.stringify(value)}`, () => {
      const result = runConsumer(
        JSON.stringify({ ...query, data: [priceRow, { ...priceRow, [field]: value }] }),
      );
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
    });
  }
});

test('consumer rejects inconsistent price responses before emitting any analysis', async (t) => {
  const success = { status: 'success', data: [priceRow], omissions: [] };
  const partial = { status: 'partial', data: [priceRow], omissions: [{ reason: 'missing_item' }] };
  for (const [label, fields] of [
    ['success with error', { ...success, error: null }],
    ['partial with error', { ...partial, error: { code: 'RESPONSE_INVALID' } }],
    ['success without omissions', { ...success, omissions: undefined }],
    ['partial without omissions', { ...partial, omissions: undefined }],
    ['omissions are not an array', { ...success, omissions: {} }],
    ['success with omissions', { ...success, omissions: partial.omissions }],
    ['partial without an omission', { ...partial, omissions: [] }],
    ['partial without a price', { ...partial, data: [] }],
    ['partial with an invalid omission', { ...partial, omissions: [null] }],
    ['partial missing one reason', { ...partial, omissions: [...partial.omissions, {}] }],
    ['partial with a blank reason', { ...partial, omissions: [{ reason: ' ' }] }],
  ]) {
    await t.test(label, () => {
      const result = runConsumer(
        JSON.stringify({ version: 1, source: { endpoint: '/api/v1/prices' }, ...fields }),
      );
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
    });
  }
});

test('consumer preserves usable partial prices and successful empty results', () => {
  for (const query of [
    {
      status: 'partial',
      data: [priceRow],
      omissions: [{ symbol: 'OTHER', reason: 'missing_item' }],
    },
    { status: 'success', data: [], omissions: [] },
  ]) {
    const input = { version: 1, source: { endpoint: '/api/v1/prices' }, ...query };
    const result = runConsumer(JSON.stringify(input));
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.query, input);
    if (query.status === 'partial') {
      assert.equal(output.report.prices[0].lastPrice, '0.000');
      assert.equal(output.report.prices[0].classification, 'timestamp_unknown');
    } else {
      assert.deepEqual(output.report.prices, []);
    }
  }
});
