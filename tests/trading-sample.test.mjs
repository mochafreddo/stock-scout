import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measureTradingSample } from '../scripts/trading-sample.ts';
import { assessTradingScan } from '../scripts/trading-scan.ts';

const dates = Array.from({ length: 120 }, (_, i) =>
  new Date(Date.UTC(2026, 11, 14 - i)).toISOString().slice(0, 10),
);
function fixture() {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    symbol: `S${i}`,
    eligible: true,
    bars: dates.map((date, j) => ({
      date,
      closePrice: j === 0 && i === 1 ? '11' : '10',
      volume: '100000',
    })),
  }));
  return {
    dates: [...dates],
    rows,
    population: 1000,
    fixedMs: 130000,
    batchesMs: Array(10).fill(21000),
    requests: 324,
    elapsedMs: 340000,
  };
}
test('a complete sample ranks liquid shares by 60-session return without changing input order', () => {
  const input = fixture();
  const result = measureTradingSample(input);
  assert.equal(result.ranking.length, 100);
  assert.deepEqual(result.ranking.slice(0, 2), ['S1', 'S0']);
  assert.equal(input.rows[0].symbol, 'S0');
  assert.equal(result.missing120, 0);
});
test('missing, duplicate and ineligible peers block publication but preserve gap counts', () => {
  const input = fixture();
  input.rows[2].bars.pop();
  input.rows[3].bars.shift();
  input.rows[4].bars[0] = input.rows[4].bars[1];
  input.rows[5].eligible = false;
  const result = measureTradingSample(input);
  assert.equal(result.missing120, 3);
  assert.equal(result.missing20, 2);
  assert.equal(result.ranking, null);
  assert.equal(result.unconfirmed, 1);
  for (const change of [
    (input) => input.rows.pop(),
    (input) => input.dates.reverse(),
    (input) => input.dates.pop(),
    (input) => {
      input.rows[0].symbol = 'S1';
    },
  ]) {
    const input = fixture();
    change(input);
    assert.throws(() => measureTradingSample(input));
  }
});
test('measured batches scale separately from calendar work and never qualify as a full day', () => {
  const input = fixture();
  input.batchesMs[0] = 22000;
  input.elapsedMs = 341010;
  const sample = measureTradingSample(input);
  assert.deepEqual(sample.projection, { minMs: 2230100, maxMs: 2330100, sample500Ms: 1230050 });
  const calendar = ['2026-12-14', '2026-12-15'].map((date) => ({
    date,
    regularMarket: { startTime: `${date}T14:30:00Z`, endTime: `${date}T21:00:00Z` },
  }));
  const row = {
    date: '2026-12-15',
    completedAt: '2026-12-14T21:06:00Z',
    configuration: 'test',
    reservedMs: 0,
    markets: ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'],
    stage: 100,
    ...sample,
  };
  const assess = () => assessTradingScan(calendar, [row], row.date, 'test');
  assert.equal(assess().next, 'full');
  assert.equal(assess().qualified, false);
  input.rows[0].eligible = false;
  Object.assign(row, measureTradingSample(input));
  assert.equal(assess().next, 'hold');
});
test('rejects over-budget or inconsistent observations before projecting', () => {
  const input = fixture();
  assert.deepEqual(
    measureTradingSample({ ...input, requests: 400, elapsedMs: 600000 }).missing,
    [],
  );
  for (const change of [
    { requests: 401, elapsedMs: 400000 },
    { elapsedMs: 600001 },
    { requests: -1 },
    { population: 99 },
    { batchesMs: [1] },
    { fixedMs: 131000 },
    { requests: NaN },
    { elapsedMs: NaN },
  ]) {
    assert.throws(() => measureTradingSample({ ...input, ...change }));
  }
});

test('a gap alone or an unverified ETF alone withholds the entire sample ranking', () => {
  for (const change of [
    (row) => {
      row.eligible = false;
    },
    (row) => {
      row.bars[20].date = row.bars[21].date;
    },
    (row) => {
      row.bars[119].closePrice = '0';
    },
    (row) => {
      row.bars[0].volume = '-1';
    },
    (row) => {
      row.bars[19].closePrice = '';
    },
  ]) {
    const input = fixture();
    change(input.rows[99]);
    const result = measureTradingSample(input);
    assert.equal(result.ranking, null);
    assert.equal(result.missing.length, 1);
  }
});

test('cannot extrapolate from skipped requests or impossible batch timing', () => {
  const sample = fixture();
  for (const observation of [
    { requests: 323 },
    { fixedMs: 1000 },
    { batchesMs: [18000, ...sample.batchesMs.slice(1)] },
    { population: Number.MAX_SAFE_INTEGER },
  ]) {
    assert.throws(() => measureTradingSample({ ...sample, ...observation }));
  }
});

test('uses the close 60 sessions ago and exactly the most recent 20 turnover days', () => {
  const input = fixture();
  input.rows[0].bars[60].closePrice = '5';
  input.rows[2].bars[19].volume = '99999';
  input.rows[3].bars[20].volume = '0';
  const ranking = measureTradingSample(input).ranking;
  assert.deepEqual(ranking.slice(0, 3), ['S0', 'S1', 'S3']);
  assert.equal(ranking.includes('S2'), false);
});

test('the 20th missing session counts as recent, the 21st only as history', () => {
  const input = fixture();
  input.rows[0].bars.splice(19, 1);
  input.rows[1].bars.splice(20, 1);
  const result = measureTradingSample(input);
  assert.equal(result.missing20, 1);
  assert.equal(result.missing120, 2);
});

test('the projected range includes the spacing between adjacent batches', () => {
  const input = fixture();
  input.batchesMs[0] = 19000;
  input.elapsedMs = 338000;
  assert.equal(measureTradingSample(input).projection.minMs, 2123000);
  input.batchesMs.fill(19000);
  input.fixedMs = 133000;
  input.elapsedMs = 323000;
  assert.deepEqual(measureTradingSample(input).projection, {
    minMs: 2123000,
    maxMs: 2123000,
    sample500Ms: 1123000,
  });
});

test('400 transmissions require at least 399 one-second intervals', () => {
  const input = { ...fixture(), requests: 400, elapsedMs: 399000 };
  assert.deepEqual(measureTradingSample(input).missing, []);
  assert.throws(() => measureTradingSample({ ...input, elapsedMs: 398999 }));
});

function commonSample() {
  const input = fixture();
  input.universe = 'us_common_120';
  for (const row of input.rows) {
    row.securityType = 'STOCK';
    row.isCommonShare = true;
  }
  return input;
}

test('only confirmed common shares count toward the 100-symbol survey', () => {
  const input = commonSample();
  const last = input.rows.pop();
  for (const rows of [
    input.rows,
    [...input.rows, { ...last, securityType: 'ETF' }],
    [...input.rows, { ...last, isCommonShare: false }],
  ]) {
    const sample = measureTradingSample({ ...input, rows });
    assert.deepEqual(sample.missing, ['sample_size']);
    assert.equal(sample.ranking, null);
    assert.equal(sample.projection, undefined);
    const calendar = ['2026-12-14', '2026-12-15'].map((date) => ({
      date,
      regularMarket: { startTime: `${date}T14:30:00Z`, endTime: `${date}T21:00:00Z` },
    }));
    const row = {
      ...sample,
      stage: 100,
      configuration: 'common',
      date: '2026-12-15',
      reservedMs: 0,
      completedAt: '2026-12-14T21:06:00Z',
      markets: ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'],
    };
    assert.equal(assessTradingScan(calendar, [row], row.date, 'common').status, 'incomplete');
  }
  input.rows.push(last);
  assert.equal(measureTradingSample(input).ranking.length, 100);
});

test('confirmed recent listings are excluded and only unresolved gaps get one bounded recheck', () => {
  const input = commonSample();
  const [recent, unknown, incomplete] = input.rows;
  recent.bars.pop();
  recent.firstTradingDay = dates[118];
  unknown.bars.shift();
  unknown.pagesComplete = true;
  incomplete.bars.pop();
  incomplete.pagesComplete = false;
  const result = measureTradingSample(input);
  assert.equal(result.shortHistory, 1);
  assert.equal(result.missing120, 2);
  assert.deepEqual(result.recheck, [{ symbol: 'S1', through: dates[0] }]);
  assert.equal(result.ranking, null);
  unknown.rechecked = true;
  assert.deepEqual(measureTradingSample(input).recheck, []);
  unknown.rechecked = false;
  assert.deepEqual(
    measureTradingSample({ ...input, requests: 400, elapsedMs: 400000 }).recheck,
    [],
  );
  assert.deepEqual(measureTradingSample({ ...input, elapsedMs: 600000 }).recheck, []);
  unknown.bars = fixture().rows[1].bars;
  incomplete.bars = fixture().rows[2].bars;
  assert.equal(measureTradingSample(input).ranking.length, 99);
});

test('a full sample with a conflicting first session cannot be promoted', () => {
  const input = commonSample();
  input.rows[0].firstTradingDay = dates[118];
  const sample = measureTradingSample(input);
  assert.deepEqual(sample.missing, ['eligibility']);
  assert.equal(sample.ranking, null);
});

test('three-market sample needs 100 common shares with a known buy market', () => {
  const input = commonSample();
  input.universe = 'us_three_market_common_120';
  for (const [i, row] of input.rows.entries()) row.market = ['AMEX', 'NYSE', 'NASDAQ'][i % 3];
  assert.equal(measureTradingSample(input).ranking.length, 100);
  const last = input.rows.pop();
  assert.deepEqual(measureTradingSample(input).missing, ['sample_size']);
  for (const market of ['US_ETC', undefined, 'OTHER']) {
    const result = measureTradingSample({ ...input, rows: [...input.rows, { ...last, market }] });
    assert.deepEqual(result.missing, ['sample_size']);
    assert.equal(result.ranking, null);
  }
  input.rows.push(last);
  last.bars.pop();
  last.pagesComplete = true;
  assert.equal(measureTradingSample(input).recheck[0].symbol, last.symbol);
});

test('a three-market measurement cannot substitute a single market for the other two', () => {
  const input = commonSample();
  input.universe = 'us_three_market_common_120';
  for (const row of input.rows) row.market = 'NYSE';
  assert.equal(measureTradingSample(input).ranking, null);
});

test('119 sessions with a gap count toward the sample, 120 require complete bars', () => {
  const input = commonSample();
  input.universe = 'us_three_market_common_120';
  for (const [i, row] of input.rows.entries()) row.market = ['AMEX', 'NYSE', 'NASDAQ'][i % 3];
  const row = input.rows[0];
  row.firstTradingDay = dates[118];
  row.bars = [];
  row.pagesComplete = true;
  const result = measureTradingSample(input);
  assert.equal(result.shortWithGaps, 1);
  assert.equal(result.shortHistory, 1);
  assert.equal(result.ranking.length, 99);
  assert.deepEqual(result.recheck, []);
  row.firstTradingDay = dates[119];
  row.rechecked = true;
  const unresolved = measureTradingSample(input);
  assert.equal(unresolved.ranking, null);
  assert.equal(unresolved.missing120, 1);
  assert.deepEqual(unresolved.recheck, []);
});
