import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTradingSample } from '../scripts/trading-comparison.ts';

const dates = Array.from({ length: 120 }, (_, i) =>
  new Date(Date.UTC(2026, 10, 30 - i)).toISOString().slice(0, 10),
);
function sample() {
  return {
    dates,
    markets: ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'],
    rows: Array.from({ length: 100 }, (_, i) => ({
      market: ['NYSE', 'NASDAQ', 'AMEX'][i % 3],
      symbol: `DEMO${i}`,
      identityConfirmed: true,
      isCommonShare: true,
      securityType: 'STOCK',
      first: {
        bars: dates.map((date, j) => ({
          date,
          closePrice: j === 0 ? '11' : '10',
          volume: '200000',
        })),
      },
    })),
  };
}
test('same sample, two policies, four rules and three accounts with no order evidence', () => {
  const result = compareTradingSample(sample());
  assert.equal(result.scenarios.length, 24);
  assert.equal(result.complete, 100);
  for (const row of result.scenarios) {
    assert.equal(row.signals, row.rule === 'breakout' ? 100 : 0);
    assert.equal(row.allocations, row.rule === 'breakout' ? (row.held === 4 ? 2 : 5) : 0);
    assert.equal(row.noSignal, row.rule === 'pullback');
    assert.deepEqual(row.change, { added: 0, removed: 0, resized: 0 });
  }
  assert.doesNotMatch(JSON.stringify(result), /DEMO|buySignals|execution/);
});
test('119 confirmed dates excluded in both, 120 allowed without first day, no stitching', () => {
  const data = sample();
  const [short, , , recovered, empty, changed] = data.rows;
  short.firstTradingDay = dates[118];
  short.first.bars.pop();
  empty.first = { bars: [] };
  empty.retry = { bars: [] };
  changed.retry = { bars: changed.first.bars.slice(1) };
  changed.first.bars.pop();
  recovered.retry = structuredClone(recovered.first);
  recovered.first.bars.pop();
  const result = compareTradingSample(data);
  assert.equal(result.complete, 97);
  assert.equal(result.short, 1);
  assert.equal(result.gaps, 2);
  assert.deepEqual(result.groups.NYSE, { total: 34, short: 1, gaps: 0 });
  assert.deepEqual(result.groups.recent20, { total: 2, short: 0, gaps: 2 });
  const breakout = result.scenarios.filter(
    (r) => r.rule === 'breakout' && !r.momentum && r.held === 3,
  );
  assert.equal(breakout[0].signals, 97);
  assert.ok(breakout[0].allocationHeld > 0);
  assert.equal(breakout[1].allocationHeld, 0);
  assert.ok(breakout[1].change.added > 0);
  assert.ok(result.scenarios.every((r) => !r.noSignal || r.policy === 'complete'));
});
test('missing peers change rank only at the uncertain boundary', () => {
  const data = sample();
  for (const [i, row] of data.rows.entries()) row.first.bars[0].closePrice = String(111 - i);
  const gap = data.rows[99];
  gap.first = { bars: [] };
  gap.retry = { bars: [] };
  const rows = compareTradingSample(data).scenarios.filter(
    (r) => r.momentum && r.rule === 'breakout' && !r.held,
  );
  assert.deepEqual(
    rows.map((r) => [r.signals, r.rankHeld]),
    [
      [49, 1],
      [50, 0],
    ],
  );
});
for (const [reason, mutate] of Object.entries({
  market: (d) => d.markets.pop(),
  outside: (d) => {
    for (const row of d.rows) if (row.market === 'AMEX') row.market = 'US_ETC';
  },
  preferred: (d) => {
    d.rows[0].isCommonShare = false;
  },
  etf: (d) => {
    d.rows[0].securityType = 'ETF';
  },
  identity: (d) => {
    d.rows[0].identityConfirmed = false;
  },
  missing: (d) => d.rows.pop(),
  duplicate: (d) => {
    d.rows[0].symbol = d.rows[1].symbol;
  },
  conflict: (d) => {
    d.rows[0].firstTradingDay = dates[118];
  },
  invalid: (d) => {
    d.rows[0].first.bars[1].volume = '-1';
  },
  noRetry: (d) => {
    d.rows[0].first = { bars: [] };
  },
  page: (d) => {
    d.rows[0].first = { bars: [] };
    d.rows[0].retry = { error: 'page' };
  },
  query: (d) => {
    d.rows[0].first = { error: 'query' };
  },
  allEmpty: (d) => {
    for (const row of d.rows) {
      row.first = { bars: [] };
      row.retry = { bars: [] };
    }
  },
}))
  test(`inconclusive: ${reason}`, () => {
    const data = sample();
    mutate(data);
    const result = compareTradingSample(data);
    assert.equal(result.status, 'inconclusive');
    assert.deepEqual(result.scenarios, []);
  });

test('a claimed first session in a calendar hole cannot establish an exclusion', () => {
  const data = sample();
  data.dates = [...dates.slice(0, 119), '2026-07-01'];
  const nonSession = dates[119];
  for (const row of data.rows) row.first.bars[119].date = data.dates[119];
  const row = data.rows[0];
  row.firstTradingDay = nonSession;
  row.first.bars.pop();
  row.retry = structuredClone(row.first);
  assert.equal(compareTradingSample(data).status, 'inconclusive');
});

test('pullback uses prior close and the reserved slot remains occupied without a signal', () => {
  const data = sample();
  for (const [i, row] of data.rows.entries()) {
    const [latest, prior, earlier] = row.first.bars;
    latest.closePrice = '10';
    if (i === 5 || i === 6) {
      earlier.closePrice = '13';
      prior.closePrice = '11';
      latest.closePrice = '12';
    }
  }
  const study = compareTradingSample(data);
  for (const row of study.scenarios.filter((r) => r.rule === 'pullback')) {
    assert.equal(row.signals, 2);
    assert.equal(row.allocations, row.held === 4 ? 0 : 2);
    assert.equal(row.allocationHeld, 0);
  }
});

test('a failed first page cannot be corrected by supplying a clean second result', () => {
  const data = sample();
  const row = data.rows[0];
  row.retry = row.first;
  row.first = { error: 'page' };
  assert.equal(compareTradingSample(data).status, 'inconclusive');
});

test('an entire sample of confirmed 119-session listings has no unresolved signal', () => {
  const data = sample();
  for (const row of data.rows) {
    row.firstTradingDay = dates[118];
    row.first.bars.pop();
  }
  const result = compareTradingSample(data);
  assert.equal(result.status, 'compared');
  assert.equal(result.short, 100);
  assert.equal(result.gaps, 0);
  assert.equal(result.scenarios.length, 24);
  assert.ok(result.scenarios.every((r) => r.noSignal && r.allocations === 0));
});
