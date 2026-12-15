import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { runTradingPilotDay, selectTradingPilot } from '../scripts/trading-pilot.ts';

const evidence = { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' };

const dates = Array.from({ length: 120 }, (_, i) =>
  new Date(Date.UTC(2026, 10, 30 - i)).toISOString().slice(0, 10),
);
const markets = ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'].map((market, i) => ({
  source: { provider: 'tossinvest', endpoint: '/api/v1/stocks/all', market, status: 'ACTIVE' },
  status: 'success',
  omissions: [],
  data: Array.from({ length: i === 3 ? 0 : 80 }, (_, n) => ({
    symbol: market + n,
    name: 'Sample',
    securityType: 'STOCK',
    isCommonShare: true,
    isinCode: '',
  })),
}));
const bars = (days, volume = '200000') =>
  days.map((date, j) => ({ date, closePrice: j === 0 ? '11' : '10', volume }));
const history = ({ symbol }) => ({
  bars: bars(dates.slice(0, 20), String(Number(symbol.match(/\d+/)[0]) + 1)),
});
function select(read = history, lists = markets) {
  return selectTradingPilot(lists, dates.slice(0, 20), read, evidence);
}
test('four-market identity check precedes exactly 200 reads and a stable 34/33/33 selection', () => {
  const lists = structuredClone(markets);
  lists[3].data.push(lists[0].data[0]);
  const seen = [];
  const sample = select((row) => {
    seen.push(row);
    return history(row);
  }, lists);
  assert.equal(seen.length, 200);
  assert.ok(!seen.some((row) => row.symbol === 'NYSE0'));
  assert.deepEqual(
    select(
      history,
      lists.reverse().map((m) => ({ ...m, data: m.data.toReversed() })),
    ),
    sample,
  );
  assert.deepEqual(
    markets.map((m) => sample.rows.filter((r) => r.market === m.source.market).length),
    [34, 33, 33, 0],
  );
  for (const market of ['NYSE', 'NASDAQ', 'AMEX']) {
    const rows = sample.rows.filter((r) => r.market === market);
    assert.deepEqual(new Set(rows.map((r) => r.band)), new Set(['low', 'middle', 'high']));
    const values = (band) =>
      rows.filter((r) => r.band === band).map((r) => Number(r.symbol.slice(market.length)));
    assert.ok(Math.max(...values('low')) < Math.min(...values('middle')));
    assert.ok(Math.max(...values('middle')) < Math.min(...values('high')));
  }
});
test('keeps missing turnover separate, splits ties deterministically and never backfills errors', () => {
  const unknown = select(() => ({ bars: [] }));
  assert.equal(unknown.rows.filter((r) => r.band === 'unknown').length, 100);
  const seen = new Set();
  const sample = select(({ market }) => {
    const first = !seen.has(market);
    seen.add(market);
    return { bars: bars(dates.slice(first ? 1 : 0, 20)) };
  });
  assert.equal(sample.rows.filter((r) => r.band === 'unknown').length, 3);
  assert.throws(() => select(() => ({ error: 'page' })), RangeError);
  assert.throws(
    () => select(() => ({ bars: bars([...dates.slice(0, 19), dates[0]]) })),
    RangeError,
  );
  for (const lists of [markets.slice(0, 3), markets.with(2, { ...markets[2], data: [] })]) {
    assert.throws(() => select(() => assert.fail(), lists), RangeError);
  }
});

function day() {
  const sample = select();
  const asOf = '2026-12-01T14:45:00Z';
  return {
    sample,
    markets: markets.map((m) => m.source.market),
    dates,
    evidence,
    asOf,
    session: { startTime: '2026-12-01T14:30:00Z', endTime: '2026-12-01T21:00:00Z' },
    rows: sample.rows.map((row) => ({
      ...row,
      identityConfirmed: true,
      isCommonShare: true,
      securityType: 'STOCK',
      first: { bars: bars(dates) },
      price: {
        currency: 'USD',
        price: '11',
        sourceTime: '2026-12-01T14:44:30Z',
        availableAt: asOf,
      },
    })),
  };
}
test('eight independent day-only accounts use the same observations and separate fill paths', () => {
  const input = day();
  const result = runTradingPilotDay(input);
  assert.equal(result.independent, false);
  assert.equal(result.liveEligible, false);
  assert.equal(result.scenarios.length, 8);
  for (const row of result.scenarios) {
    const { base, adverse, partial, missed } = row.paths;
    assert.equal(base.fills.length, row.rule === 'breakout' ? 5 : 0);
    if (row.rule === 'pullback') {
      assert.equal(base.cashUsdCents, 80000n);
      continue;
    }
    assert.equal(base.cashUsdCents, 16000n);
    assert.equal(base.fills[4].amountUsdCents, 12765n);
    assert.equal(base.fills[0].quantityMicros, 128000000000n / 11011n);
    assert.equal(adverse.fills[0].quantityMicros, 128000000000n / 11033n);
    assert.equal(partial.fills[0].quantityMicros, base.fills[0].quantityMicros / 2n);
    assert.equal(missed.fills.length, 4);
  }
  assert.deepEqual(runTradingPilotDay(input), result);
});

test('hold outside regular opening window and reject substituted identities and future history', () => {
  const input = day();
  for (const asOf of ['2026-12-01T14:44:59.999Z', '2026-12-01T14:50:00Z', '2026-12-02T14:45:00Z']) {
    assert.throws(() => runTradingPilotDay({ ...input, asOf }), RangeError);
  }
  for (const change of [
    { symbol: 'OTHER' },
    { isinCode: 'US0378331005' },
    { first: { error: 'query' } },
  ]) {
    assert.throws(
      () =>
        runTradingPilotDay({ ...input, rows: input.rows.with(0, { ...input.rows[0], ...change }) }),
      RangeError,
    );
  }
  assert.throws(
    () => runTradingPilotDay({ ...input, dates: dates.with(0, '2026-12-01') }),
    RangeError,
  );
});
test('stale, absent, future, untradable and nonregular prices cannot be replaced by other signals', () => {
  const input = day();
  const selected = runTradingPilotDay(input).scenarios.find(
    (r) => r.rule === 'breakout',
  ).allocations;
  const rows = selected.map((a) =>
    input.rows.find((r) => a.listingId === [r.market, r.symbol].join(':')),
  );
  rows[0].price.sourceTime = '2026-12-01T14:44:29.999Z';
  delete rows[1].price;
  rows[2].price.availableAt = '2026-12-01T14:45:01Z';
  rows[3].tradable = false;
  rows[4].price.session = 'pre';
  const result = runTradingPilotDay(input);
  for (const row of result.scenarios.filter((s) => s.rule === 'breakout')) {
    assert.deepEqual(
      row.held.map((h) => h.reason),
      ['stale', 'missing', 'invalid', 'untradable', 'outside_session'],
    );
    for (const path of Object.values(row.paths)) assert.equal(path.fills.length, 0);
  }
});
test('gap after retry keeps current and complete-only allocation decisions separate', () => {
  const input = day();
  const row = input.rows[0];
  row.first.bars.shift();
  row.retry = structuredClone(row.first);
  const result = runTradingPilotDay(input);
  assert.equal(result.coverage.gaps, 1);
  const breakout = result.scenarios.filter((r) => r.rule === 'breakout' && !r.momentum);
  assert.equal(breakout.find((r) => r.policy === 'current').paths.base.fills.length, 3);
  assert.equal(breakout.find((r) => r.policy === 'complete').paths.base.fills.length, 5);
});

test('requires data use evidence before reading and running', () => {
  assert.throws(
    () => selectTradingPilot(markets, dates.slice(0, 20), () => assert.fail(), {}),
    RangeError,
  );
  assert.throws(
    () => runTradingPilotDay({ ...day(), evidence: { processing: 'denied' } }),
    RangeError,
  );
});

test('runs with no filesystem writes and no prior balance in a restricted process', () => {
  const child = spawnSync(
    process.execPath,
    [
      '--permission',
      '--allow-fs-read=.',
      '--input-type=module',
      '-e',
      `
 import {runTradingPilotDay} from './scripts/trading-pilot.ts';
 import {readFileSync} from 'node:fs';
 if(process.permission.has('fs.write'))throw new Error('Write permission');
 const input=JSON.parse(readFileSync(0,'utf8'));
 for(let i=0;i<2;i++){
 const result=runTradingPilotDay(input);
 if(!result.scenarios.some(s=>s.paths.base.fills.length===5))throw new Error('No fills');
 for(const row of input.rows)row.tradable=false;
 if(runTradingPilotDay(input).scenarios.some(s=>s.paths.base.cashUsdCents!==80000n))throw new Error('Carried cash');
 for(const row of input.rows)row.tradable=true;
 }`,
    ],
    { input: JSON.stringify(day()), encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
});

test('requires daily market coverage and enforces the price move boundary', () => {
  const input = day();
  assert.throws(
    () => runTradingPilotDay({ ...input, markets: input.markets.slice(0, 3) }),
    RangeError,
  );
  for (const row of input.rows) row.price.price = '11.33';
  assert.ok(runTradingPilotDay(input).scenarios.some((s) => s.paths.base.fills.length === 5));
  for (const row of input.rows) row.price.price = '11.33001';
  assert.ok(runTradingPilotDay(input).scenarios.every((s) => !s.paths.base.fills.length));
});

test('unknown CLI session permits approximation, confirmed nonregular session does not', () => {
  const input = day();
  for (const row of input.rows) row.price.session = 'unknown';
  const result = runTradingPilotDay(input);
  assert.ok(result.scenarios.some((s) => s.paths.base.fills.length === 5));
  assert.ok(result.limitations.includes('session_and_orderability_not_guaranteed'));
});
test('keeps confirmed delistings and suspensions visible even without an allocation', () => {
  const input = day();
  const [removed, suspended, untradable] = input.rows.slice(-3);
  removed.listingStatus = 'delisted';
  suspended.listingStatus = 'suspended';
  for (const row of [removed, suspended]) row.first = { bars: [] };
  untradable.tradable = false;
  const result = runTradingPilotDay(input);
  assert.equal(result.coverage.total, 100);
  assert.equal(result.coverage.complete, 98);
  assert.deepEqual(
    result.restrictions.map((r) => r.reason),
    ['delisted', 'suspended', 'untradable'],
  );
  assert.ok(
    result.scenarios.every((s) =>
      s.paths.base.fills.every(
        (f) => !result.restrictions.some((r) => r.listingId === f.listingId),
      ),
    ),
  );
  removed.identityConfirmed = false;
  assert.throws(() => runTradingPilotDay(input), RangeError);
});
