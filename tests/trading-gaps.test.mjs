import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnoseTradingGaps } from '../scripts/trading-gaps.ts';

const dates = Array.from({ length: 120 }, (_, i) =>
  new Date(Date.UTC(2026, 11, 14 - i)).toISOString().slice(0, 10),
);
function sample(symbol, omitted = [], market = 'NYSE') {
  return {
    symbol,
    market,
    first: {
      bars: dates
        .filter((_, i) => !omitted.includes(i))
        .map((date) => ({ date, closePrice: '10', volume: '0' })),
    },
  };
}
test('counts gaps by market and position, counting mixed gaps only once per listing', () => {
  const rows = [
    sample('A'),
    sample('B', [0]),
    sample('C', [119]),
    sample('D', [19, 20]),
    sample('E', [0, 30, 119]),
    sample('F', [20], 'AMEX'),
  ];
  const result = diagnoseTradingGaps(dates, rows);
  assert.deepEqual(result.NYSE.first, { complete: 1, latest: 1, start: 1, internal: 1, mixed: 1 });
  assert.equal(result.NYSE.total, 5);
  assert.equal(result.NYSE.recent20, 3);
  assert.equal(result.AMEX.recent20, 0);
  assert.deepEqual(result.AMEX.first, { internal: 1 });
});

test('only verified first trading days explain a short history, never a KST label alone', () => {
  const leading = sample('A', [119]);
  const rows = [
    { ...leading, listDateKst: dates[118] },
    { ...sample('B', [119]), firstTradingDay: dates[118] },
    { ...sample('C'), firstTradingDay: dates[118] },
    { ...sample('D', [119, 15]), firstTradingDay: dates[118] },
    { ...sample('E'), first: { bars: [] } },
  ];
  const { NYSE } = diagnoseTradingGaps(dates, rows);
  assert.deepEqual(NYSE.first, { start: 1, shortHistory: 1, conflict: 1, internal: 1, empty: 1 });
  assert.equal(NYSE.startNearListDate, 1);
});

test('keeps request and page failures separate from observed gaps, rejects unusable bars', () => {
  const rows = [
    { ...sample('A'), first: { error: 'query' } },
    { ...sample('B'), first: { error: 'page' } },
    sample('C'),
    sample('D'),
  ];
  rows[2].first.bars[0].closePrice = '0';
  rows[3].first.bars[0] = rows[3].first.bars[1];
  const { NYSE } = diagnoseTradingGaps(dates, rows);
  assert.deepEqual(NYSE.first, { query: 1, page: 1, invalid: 2 });
  assert.equal(NYSE.recent20, 0);
});

test('compares missing date sets without splicing two attempts or losing the first result', () => {
  const rows = [[], [0], [0, 1], [0, 2], [0, 1, 2]].map((gaps, i) => ({
    ...sample(`S${i}`, [0, 1]),
    retry: sample('X', gaps).first,
  }));
  rows.push(
    { ...sample('F', [0]), retry: { error: 'query' } },
    { ...sample('G', [0]), retry: { error: 'page' } },
    sample('H', [0]),
  );
  const { NYSE } = diagnoseTradingGaps(dates, rows);
  assert.deepEqual(NYSE.first, { latest: 8 });
  assert.deepEqual(NYSE.retry, {
    recovered: 1,
    improved: 1,
    unchanged: 1,
    changed: 1,
    worse: 1,
    query: 1,
    page: 1,
  });
  assert.equal(NYSE.total, 8);
});

test('requires a unique US sample and a descending 120-day calendar', () => {
  const row = sample('A');
  for (const bad of [dates.slice(1), dates.toReversed(), [dates[1], ...dates.slice(1)]])
    assert.throws(() => diagnoseTradingGaps(bad, [row]));
  assert.throws(() => diagnoseTradingGaps(dates, [row, sample('a', [], 'AMEX')]));
  assert.throws(() => diagnoseTradingGaps(dates, [sample('A', [], 'OTHER')]));
  assert.throws(() => diagnoseTradingGaps(dates, [{ ...row, retry: row.first }]));
});

test('separates stale endpoints and older listing labels even with mixed gaps', () => {
  const { NYSE } = diagnoseTradingGaps(dates, [
    { ...sample('A', [0, 8]), listDateKst: '2000-01-01' },
    sample('B', [2]),
    sample('C', [0]),
  ]);
  assert.equal(NYSE.latestMissing, 2);
  assert.equal(NYSE.listedBeforeWindow, 1);
  assert.equal(NYSE.recent20, 3);
});

test('reports conflicting bars even when verified trading starts after the sample', () => {
  const { NYSE } = diagnoseTradingGaps(dates, [
    { ...sample('A'), firstTradingDay: '2026-12-15' },
    { ...sample('B'), firstTradingDay: dates[119] },
    { ...sample('C'), firstTradingDay: '2000-01-01' },
  ]);
  assert.deepEqual(NYSE.first, { conflict: 1, complete: 2 });
});

test('post-listing gaps count separately for confirmed short histories only', () => {
  const { NYSE } = diagnoseTradingGaps(dates, [
    { ...sample('A', [119, 2]), firstTradingDay: dates[118] },
    { ...sample('B'), firstTradingDay: dates[118], first: { bars: [] } },
    { ...sample('C', [2]), firstTradingDay: dates[119] },
    { ...sample('D'), firstTradingDay: dates[118] },
    { ...sample('E', [119]), firstTradingDay: dates[118] },
  ]);
  assert.equal(NYSE.shortWithGaps, 2);
  assert.equal(NYSE.recent20, 3);
  assert.equal(NYSE.first.conflict, 1);
});
