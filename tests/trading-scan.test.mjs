import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assessTradingScan } from '../scripts/trading-scan.ts';

function run(day, finish = '09:00:00', extra = {}) {
  const date = `2026-12-${String(day).padStart(2, '0')}`;
  return {
    date,
    configuration: 'v1',
    stage: 'full',
    reservedMs: 3600000,
    completedAt: `${date}T${finish}Z`,
    markets: ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'],
    missing: [],
    ...extra,
  };
}
const calendar = Array.from({ length: 10 }, (_, i) => {
  const date = `2026-12-${10 + i}`;
  return {
    date,
    regularMarket: [12, 13, 19].includes(10 + i)
      ? null
      : { startTime: `${date}T14:00:00Z`, endTime: `${date}T21:00:00Z` },
  };
});
const assess = (rows, days = calendar) => assessTradingScan(days, rows, rows.at(-1).date, 'v1');
test('16 hours until cutoff less one reserved hour gives 12 hours of planned work', () => {
  assert.equal(assess([run(11, '10:00:00', { reservedMs: 0 })]).status, 'warning');
  assert.equal(assess([run(11, '10:00:00')]).status, 'normal');
  assert.equal(assess([run(11, '10:00:00.001')]).status, 'warning');
  assert.equal(assess([run(11, '13:00:00')]).status, 'warning');
  assert.equal(assess([run(11, '13:00:00.001')]).status, 'late');
});

test('only complete full scans in the same configuration count once per scheduled day', () => {
  const rows = [11, 14, 15, 16, 17].map((day) => run(day));
  rows[1].completedAt = '2026-12-13T18:00:00Z';
  assert.equal(assess([run(14)]).status, 'warning');
  assert.equal(assess(rows).qualified, true);
  for (const change of [
    { configuration: 'v2' },
    { stage: 100 },
    { markets: ['NYSE'] },
    { markets: ['NYSE', 'NASDAQ', 'AMEX'] },
    { missing: ['history'] },
    { completedAt: null },
  ]) {
    const other = structuredClone(rows);
    Object.assign(other[1], change);
    assert.equal(assess(other).qualified, false);
  }
  assert.equal(assess([...rows, rows[4]]).qualified, true);
  assert.equal(assess([rows[0], ...rows.slice(2)]).qualified, false);
  assert.equal(
    assess(
      rows,
      calendar.filter((d) => d.date !== '2026-12-12'),
    ).qualified,
    false,
  );
  assert.equal(
    assess(
      [run(14)],
      calendar.filter((d) => d.date !== '2026-12-12'),
    ).status,
    'calendar_unconfirmed',
  );
});

test('late and warning count toward the rolling five, a rerun does not erase an overrun', () => {
  const rows = [run(11, '13:01:00'), run(11), run(14), run(15), run(16), run(17)];
  assert.equal(assess(rows).reviewReduction, true);
  assert.equal(assess([...rows, run(18)]).reviewReduction, false);
  assert.equal(assess([run(11, '13:01:00'), run(11, '13:01:00')]).reviewReduction, false);
});

test('projected lower and upper durations include retries and remaining pages; sample never qualifies', () => {
  const next = (minMs, maxMs, stage = 100) =>
    assess([run(11, '09:00:00', { stage, projection: { minMs, maxMs, sample500Ms: 1500000 } })]);
  assert.equal(next(40000000, 43200000).next, 'full');
  assert.equal(next(40000000, 43200001).next, 500);
  assert.equal(next(40000000, 43200001, 500).next, 'hold');
  assert.equal(next(43200001, 45000000).next, 'hold');
  assert.equal(next(43200001, 45000000).reviewReduction, true);
  assert.equal(next(0, 1).qualified, false);
  assert.equal(next(45000000, 1).next, 'hold');
});

test('a short session changes the budget and an incomplete late run still records the overrun', () => {
  const days = structuredClone(calendar);
  days[0].regularMarket.endTime = '2026-12-10T16:00:00Z';
  assert.equal(assess([run(11, '09:30:00')], days).status, 'warning');
  const r = assess([run(11, '13:01:00', { missing: ['page'] }), run(14)]);
  assert.equal(r.reviewReduction, true);
  assert.equal(assess([run(11, '13:00:00.0001')]).status, 'late');
});

test('the optional 500 listing step requires its own cost bound', () => {
  for (const [sample500Ms, next] of [
    [undefined, 'hold'],
    [43200001, 'hold'],
    [43200000, 500],
  ]) {
    assert.equal(
      assess([
        run(11, '09:00:00', {
          stage: 100,
          projection: { minMs: 40000000, maxMs: 45000000, sample500Ms },
        }),
      ]).next,
      next,
    );
  }
});

test('short histories count as surveyed, gaps trigger review once per listing and session', () => {
  const id = 'NYSE:X:US1234567890';
  const rows = [11, 14, 15, 16, 17].map((day, i) =>
    run(day, '09:00:00', {
      histories: [{ listingId: id, status: i < 3 ? 'short_gap' : 'short' }],
    }),
  );
  rows[1].completedAt = '2026-12-13T18:00:00Z';
  assert.equal(assess(rows).qualified, true);
  assert.deepEqual(assess(rows).gapReviews, [{ listingId: id, days: 3, review: true }]);
  assert.equal(assess([...rows.slice(1), rows[4]]).gapReviews[0].review, null);
  rows[0].histories[0].listingId = 'NYSE:X:US9876543210';
  assert.equal(
    assess([rows[0], rows[1], ...rows.slice(1)]).gapReviews.find((r) => r.listingId === id).review,
    null,
  );
  rows[0].histories.push({ listingId: id, status: 'complete' });
  assert.equal(
    assess([rows[0], rows[1], ...rows.slice(1)]).gapReviews.find((r) => r.listingId === id).review,
    false,
  );
  rows[3].histories[0].status = 'gap';
  assert.equal(assess(rows).qualified, false);
  assert.equal(assess(rows.slice(0, 4)).status, 'incomplete');
  assert.equal(assess(rows).gapReviews.find((r) => r.listingId === id).review, true);
});

test('a gap seen only on a rerun counts once without replacing the first scan verdict', () => {
  const listingId = 'AMEX:X';
  const rows = [11, 14, 15, 16, 17].map((day, i) =>
    run(day, '09:00:00', { histories: [{ listingId, status: i < 2 ? 'short_gap' : 'complete' }] }),
  );
  rows[1].completedAt = '2026-12-13T18:00:00Z';
  const retry = run(17, '09:30:00', { histories: [{ listingId, status: 'gap' }] });
  const result = assess([...rows, retry, retry]);
  assert.equal(result.qualified, true);
  assert.deepEqual(result.gapReviews, [{ listingId, days: 3, review: true }]);
});

test('an observed comparison gap still prevents sample expansion', () => {
  const row = run(11, '09:00:00', {
    stage: 100,
    histories: [{ listingId: 'NYSE:B', status: 'gap' }],
    projection: { minMs: 100, maxMs: 200 },
  });
  assert.equal(assess([row]).next, 'hold');
  assert.equal(assess([row]).qualified, false);
});
