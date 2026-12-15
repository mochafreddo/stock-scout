import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runTradingBacktest } from '../scripts/trading-backtest.ts';
import {
  syntheticBacktestDays,
  syntheticBacktestInput,
} from '../scripts/trading-backtest-example.ts';
import { freezeTradingStrategies } from '../scripts/trading-strategy.ts';

const dates = ['2025-09-15', '2025-09-16', '2025-09-17', '2025-09-18'];
const plan = {
  from: dates[0],
  through: dates[3],
  decisionDates: [dates[3]],
  evaluation: 'return_improvement',
  research: [],
};
const [pullback, , breakout] = freezeTradingStrategies(plan);
const stock = 'NYSE:A:US0123456789';
const etf = 'NYSE:INDEX';
function example(change = () => {}) {
  const days = syntheticBacktestDays();
  change(days);
  return syntheticBacktestInput(days);
}

test('replay to backtest: dollar entry, quantity exit and a fresh allocation after costs', () => {
  const input = example();
  const { base } = runTradingBacktest(input).paths;
  assert.deepEqual(
    base.orders.map((o) => [
      o.side,
      o.listingId,
      o.filledUsdCents,
      o.quantityMicros,
      o.feeUsdCents,
    ]),
    [
      ['buy', stock, 16000n, 15984015n, 8n],
      ['sell', stock, 12774n, 15984015n, 7n],
      ['buy', stock, 15481n, 12887945n, 8n],
    ],
  );
  assert.deepEqual(
    base.days.map((d) => [d.cashUsdCents, d.equityUsdCents]),
    [
      [83992n, 99976n],
      [96759n, 96759n],
      [81270n, 96735n],
      [81270n, 95446n],
    ],
  );
  assert.deepEqual(base.closedTrades, [
    { listingId: stock, entryDate: dates[0], exitDate: dates[1] },
  ]);
  assert.equal(base.maxDrawdownPercent, 4.554);
  assert.ok(Math.abs(base.cagrPercent + 99.65549876397753) < 1e-9);
});

test('each adverse fill changes later allocations, closing dates and terminal USD performance', () => {
  const { paths } = runTradingBacktest(example());
  for (const [name, buy, cash, shares, equity, cagr, drawdown, count] of [
    ['base', 15481n, 81270n, 12887945n, 95446n, -99.65549876397753, 4.554, 1],
    ['slippage', 15473n, 81227n, 12855599n, 95368n, -99.68811669970333, 4.632, 1],
    ['buyMiss', 16000n, 83992n, 13320013n, 98644n, -81.00677409818252, 1.356, 0],
    ['buyHalf', 15740n, 82631n, 13103563n, 97044n, -97.40268964135521, 2.956, 1],
    ['sellMiss', 0n, 83992n, 15984015n, 101574n, 568.6685601340466, 3.221, 0],
    ['sellHalf', 6404n, 83967n, 13323343n, 98622n, -81.51527443682791, 3.232, 0],
  ]) {
    const path = paths[name];
    const last = path.days.at(-1);
    const third = path.orders.find((order) => order.date === dates[2]);
    assert.deepEqual(
      [
        third?.filledUsdCents ?? 0n,
        last.cashUsdCents,
        last.positions[stock].quantityMicros,
        last.equityUsdCents,
        path.closedTrades.length,
      ],
      [buy, cash, shares, equity, count],
      name,
    );
    assert.ok(Math.abs(path.cagrPercent - cagr) < 1e-9, name);
    assert.equal(path.maxDrawdownPercent, drawdown, name);
  }
  assert.equal(paths.sellHalf.days[3].positions[stock].entryDate, dates[0]);
  assert.deepEqual(
    paths.buyMiss.orders.map((o) => o.date),
    [dates[0], dates[2]],
  );
});

test('benchmark buy and hold has the same execution costs and slippage but no stock fill shock', () => {
  const input = example();
  const result = runTradingBacktest(input);
  const { base, slippage, buyMiss } = result.paths;
  assert.deepEqual(
    base.benchmark.orders.map((o) => [o.date, o.listingId, o.filledUsdCents, o.feeUsdCents]),
    [[dates[0], etf, 99950n, 50n]],
  );
  assert.deepEqual(
    base.benchmark.days.map((d) => d.equityUsdCents),
    [99850n, 99850n, 99850n, 99850n],
  );
  assert.equal(slippage.benchmark.days.at(-1).equityUsdCents, 99651n);
  assert.deepEqual(buyMiss.benchmark, base.benchmark);
  const extra = runTradingBacktest({
    ...input,
    costs: { transactionBps: 10, fxBps: 20, taxBps: 100 },
  }).paths.base;
  assert.equal(extra.days[0].cashUsdCents, 83944n);
  assert.equal(extra.orders[1].taxUsdCents, 128n);
  assert.equal(extra.orders[1].transactionUsdCents, 13n);
  assert.equal(extra.orders[1].fxUsdCents, 26n);
  assert.equal(extra.benchmark.orders[0].filledUsdCents, 99650n);
  assert.equal(extra.benchmark.days[0].cashUsdCents, 0n);
});

test('both books receive one cash dividend on prior shares before a split at raw prices', () => {
  const input = example((days) => {
    const last = days.at(-1);
    for (const row of last.prices) row.price = row.symbol === 'A' ? '5.5' : '10';
    for (const row of last.quotes) row.bid = row.ask = row.symbol === 'A' ? '5.5' : '10';
    for (const page of last.candlePages)
      for (const row of page.batch.data)
        for (const bar of row.data)
          bar.openPrice =
            bar.highPrice =
            bar.lowPrice =
            bar.closePrice =
              String(Number(bar.closePrice) / 2);
  });
  const last = input.days.at(-1);
  last.actions = [stock, etf].map((listingId) => ({
    listingId,
    id: `${listingId}-split`,
    dividendUsd: '1',
    splitFrom: 1n,
    splitTo: 2n,
  }));
  const { base } = runTradingBacktest(input).paths;
  const a = base.days.at(-1);
  const b = base.benchmark.days.at(-1);
  assert.deepEqual(
    [a.cashUsdCents, a.positions[stock].quantityMicros, a.equityUsdCents],
    [82558n, 25775890n, 96734n],
  );
  assert.deepEqual(
    [b.cashUsdCents, b.positions[etf].quantityMicros, b.equityUsdCents],
    [4992n, 99850148n, 104842n],
  );
  assert.throws(
    () =>
      runTradingBacktest({
        ...input,
        days: [...input.days.slice(0, 3), { ...last, priceBasis: 'total_return' }],
      }),
    RangeError,
  );
  last.actions.push(last.actions[0]);
  assert.throws(() => runTradingBacktest(input), RangeError);
});

test('only a continuous independent run supplies closed trades for adjudication', () => {
  const result = runTradingBacktest(example());
  assert.equal(result.strategyVersion, breakout.version);
  assert.deepEqual(
    result.coverage.map((d) => d.independent),
    [true, true, true, true],
  );
  assert.equal(result.independent, true);
  assert.deepEqual(result.independentTrades, result.paths.base.closedTrades);
  const mixed = runTradingBacktest(
    example((days) => {
      days[1].sampleUse = 'exploration';
    }),
  );
  assert.deepEqual(
    mixed.coverage.map((d) => d.independent),
    [true, false, true, true],
  );
  assert.equal(mixed.independent, false);
  assert.deepEqual(mixed.independentTrades, []);
  assert.equal(mixed.paths.base.closedTrades.length, 1);
  assert.ok(mixed.coverage[1].reasons.includes('SAMPLE_NOT_INDEPENDENT'));
  const missing = example((days) => {
    days[0].dailyOpens = days[0].prices;
    days[0].quotes = days[0].quotes.filter((row) => row.symbol === 'INDEX');
  });
  const openOnly = runTradingBacktest(missing);
  assert.equal(openOnly.independent, false);
  assert.ok(openOnly.coverage[0].reasons.includes('DAILY_OPEN_ONLY'));
  assert.equal(openOnly.paths.base.orders[0].date, dates[2]);
  assert.equal(openOnly.paths.sellHalf.stress.target, undefined);
  const reused = freezeTradingStrategies({
    ...plan,
    research: [{ experimentId: 'selection', from: '2025-09-12', through: '2025-09-12' }],
  })[2];
  assert.equal(runTradingBacktest({ ...example(), strategy: reused }).independent, false);
});

test('the comparison holds on missing identity, chronology, fresh prices, FX or cost evidence', () => {
  const input = example();
  const { days, benchmark, costs } = input;
  for (const change of [
    { initialUsdCents: 0n },
    { days: [] },
    { days: days.slice(0, 1) },
    { days: [days[0], ...days] },
    { days: [days[0], days[2], days[3]] },
    { benchmark: { ...benchmark, listingId: 'NYSE:OTHER' } },
    { benchmark: { ...benchmark, index: 'different' } },
    { benchmark: { ...benchmark, source: ' ' } },
    { benchmark: { ...benchmark, availableAt: days[1].frame.asOf } },
    { costs: { ...costs, fxBps: -1 } },
    { costs: { ...costs, taxBps: NaN } },
  ])
    assert.throws(() => runTradingBacktest({ ...input, ...change }), RangeError);
  for (const change of [
    { krwPerUsdHundredths: 0n },
    { availableAt: days[1].frame.asOf },
    { actions: null },
  ]) {
    assert.throws(
      () => runTradingBacktest({ ...input, days: [{ ...days[0], ...change }, ...days.slice(1)] }),
      RangeError,
    );
  }
  for (const change of [
    (rows) => {
      rows[0].quotes[1].sourceTime = `${dates[0]}T13:44:00Z`;
    },
    (rows) => {
      rows[0].prices[1].price = '22';
    },
    (rows) => {
      rows[0].quotes[1].ask = '21';
    },
    (rows) => {
      rows[1].prices[0].sourceTime = `${dates[1]}T13:44:00Z`;
    },
    (rows) => {
      rows[2].listing.basis = 'current_only';
    },
  ])
    assert.throws(() => runTradingBacktest(example(change)), RangeError);
});

test('KRW risk applies before orders on each path and persists through an FX recovery', () => {
  const input = example();
  input.days[1].krwPerUsdHundredths = 104000n;
  const stopped = runTradingBacktest(input);
  assert.equal(stopped.riskBreach, true);
  assert.deepEqual(
    stopped.paths.base.days.map((d) => d.riskStage),
    [0, 20, 20, 20],
  );
  assert.deepEqual(
    stopped.paths.base.orders.map((o) => o.side),
    ['buy', 'sell'],
  );
  assert.equal(stopped.paths.buyMiss.orders.length, 1);
  assert.equal(stopped.paths.buyMiss.days[1].riskStage, 20);
  input.days[1].krwPerUsdHundredths = 91000n;
  const halted = runTradingBacktest(input);
  assert.equal(halted.paths.base.orders.length, 1);
  assert.equal(halted.paths.base.days[1].riskStage, 30);
  assert.equal(halted.paths.base.days.at(-1).positions[stock].quantityMicros, 15984015n);
  assert.deepEqual(halted.paths.base.closedTrades, []);
});

test('replacement costs reduce candidate funding once and keep the incumbent on its own six paths', () => {
  const input = example();
  const incumbent = freezeTradingStrategies(plan)[3];
  const result = runTradingBacktest({ ...input, replacement: { incumbent, costUsdCents: 1000n } });
  const { base, buyMiss, sellHalf } = result.paths;
  assert.equal(result.incumbentVersion, incumbent.version);
  assert.equal(base.orders[0].plannedUsdCents, 15840n);
  assert.equal(base.days[0].cashUsdCents, 83152n);
  assert.equal(buyMiss.days[1].cashUsdCents, 99000n);
  assert.equal(base.incumbent.days.at(-1).equityUsdCents, 95446n);
  assert.equal(sellHalf.incumbent.days.at(-1).equityUsdCents, 98622n);
  assert.equal(base.benchmark.days[0].equityUsdCents, 99850n);
  assert.ok(
    Math.abs(base.againstIncumbent.excessCagrPoints - (base.cagrPercent + 99.65549876397753)) <
      1e-9,
  );
  assert.ok(
    Math.abs(base.againstBenchmark.drawdownReductionPoints - (0.15 - base.maxDrawdownPercent)) <
      1e-9,
  );
  const other = freezeTradingStrategies({ ...plan, evaluation: 'risk_reduction' })[0];
  const shorter = freezeTradingStrategies({ ...plan, from: dates[1] })[0];
  for (const replacement of [
    { incumbent: other, costUsdCents: 1n },
    { incumbent: shorter, costUsdCents: 1n },
    { incumbent: breakout, costUsdCents: 0n },
    { incumbent: pullback, costUsdCents: -1n },
    { incumbent: pullback, costUsdCents: 100000n },
    { incumbent: pullback },
  ])
    assert.throws(() => runTradingBacktest({ ...input, replacement }), RangeError);
});

test('a later maximum on both sides is selected from the base book and missing targets stay visible', () => {
  const input = example((rows) => {
    const last = rows.at(-1);
    last.prices[0].price = '7';
    last.quotes[0].ask = last.quotes[0].bid = '7';
    const bar = last.candlePages[0].batch.data[0].data[0];
    bar.openPrice = bar.highPrice = bar.lowPrice = bar.closePrice = '7';
  });
  input.days[1].actions = [
    { id: 'bonus', listingId: stock, splitFrom: 1n, splitTo: 1n, dividendUsd: '100' },
  ];
  const result = runTradingBacktest(input);
  assert.equal(result.paths.buyHalf.stress.target.date, dates[2]);
  assert.equal(result.paths.sellMiss.stress.target.date, dates[3]);
  assert.equal(result.paths.buyMiss.orders.length, 3);
  assert.equal(result.paths.sellHalf.closedTrades.length, 1);
  assert.equal(result.completeScenarios, true);
  const quiet = runTradingBacktest({ ...input, strategy: pullback });
  assert.equal(quiet.completeScenarios, false);
  assert.equal(quiet.paths.base.closedTrades.length, 0);
});

test('the public result retains execution inputs, daily USD and KRW marks and concentration', () => {
  const result = runTradingBacktest(syntheticBacktestInput());
  assert.deepEqual(
    [result.from, result.through, result.initialUsdCents, result.benchmark.listingId],
    [dates[0], dates[3], 100000n, etf],
  );
  assert.deepEqual(result.costs, { feeBps: 5, taxBps: 0, fxBps: 0, transactionBps: 0 });
  const { base } = result.paths;
  assert.deepEqual(
    base.days.map((d) => [d.entries, d.exits]),
    [
      [1, 0],
      [0, 1],
      [1, 0],
      [0, 0],
    ],
  );
  assert.equal(base.days[0].equityKrwE4, 12996880000n);
  assert.equal(base.orders[0].referencePriceUsd, '10');
  assert.equal(base.orders[0].sourceTime, '2025-09-15T13:45:00Z');
  assert.equal(base.orders[1].plannedQuantityMicros, 15984015n);
  assert.equal(result.paths.sellHalf.days[2].entries, 0);
  assert.equal(base.benchmark.orders[0].sourceTime, base.orders[0].sourceTime);
});

test('a benchmark declaration must bind the exact ETF identity and cover the whole period', () => {
  const input = example();
  for (const changes of [
    { listingId: stock },
    { validThrough: dates[2] },
    { leveraged: true },
    { inverse: true },
    { category: 'bond' },
  ])
    assert.throws(
      () => runTradingBacktest({ ...input, benchmark: { ...input.benchmark, ...changes } }),
      RangeError,
    );
});

test('sale costs that trigger a KRW stop prevent the next purchase in the same session', () => {
  const input = example((days) => {
    const second = days[1];
    second.prices[1].price = '21';
    second.quotes[1].bid = second.quotes[1].ask = '21';
    const bar = second.candlePages[0].batch.data[1].data[0];
    bar.openPrice = bar.highPrice = bar.lowPrice = bar.closePrice = '21';
  });
  input.days[1].krwPerUsdHundredths = 107480n;
  const { base, sellMiss } = runTradingBacktest(input).paths;
  assert.equal(base.days[1].riskStage, 20);
  assert.deepEqual(
    base.orders.map((o) => o.side),
    ['buy', 'sell'],
  );
  assert.equal(sellMiss.orders[2].listingId, etf);
  assert.equal(sellMiss.orders[2].date, dates[1]);
});

test('a cash-only book cannot be reported as an invested benchmark', () => {
  assert.throws(() => runTradingBacktest({ ...example(), initialUsdCents: 1n }), RangeError);
});

test('later ranked buys in one session use actual cash and equity after a stressed fill', () => {
  const input = example((days) => {
    const first = days[0];
    first.prices[1].price = '21';
    first.quotes[1].bid = first.quotes[1].ask = '21';
    const bar = first.candlePages[0].batch.data[1].data[0];
    bar.openPrice = bar.highPrice = bar.lowPrice = bar.closePrice = '21';
  });
  const { base, buyMiss, buyHalf } = runTradingBacktest(input).paths;
  assert.equal(base.orders[1].date, dates[0]);
  assert.equal(base.orders[1].listingId, etf);
  assert.deepEqual(
    [base, buyMiss, buyHalf].map((path) => path.orders[1].plannedUsdCents),
    [15996n, 16000n, 15998n],
  );
});

test('unsettled full and partial sales cannot finance a competing buy or its rounded costs', () => {
  const input = example((days) => {
    for (const day of days) {
      const market = day.listing.markets.find((row) => row.source.market === 'NYSE');
      for (const symbol of ['B', 'C', 'D', 'E']) {
        market.data.push({ ...market.data[0], symbol, isinCode: '' });
        for (const observations of [day.prices, day.quotes, day.conditions]) {
          observations.push({ ...observations[0], symbol, isinCode: null });
        }
        for (const { batch } of day.candlePages) {
          const row = batch.data[0];
          batch.data.push({ ...row, symbol, source: { ...row.source, symbol } });
        }
      }
    }
    const second = days[1];
    second.prices[1].price = '21';
    second.quotes[1].ask = second.quotes[1].bid = '21';
    const bar = second.candlePages[0].batch.data[1].data[0];
    bar.openPrice = bar.highPrice = bar.lowPrice = bar.closePrice = '21';
  });
  input.costs = { transactionBps: 10, fxBps: 20, taxBps: 0 };
  const incumbent = freezeTradingStrategies({ ...plan, trendDays: 61 })[2];
  const { paths } = runTradingBacktest({ ...input, replacement: { incumbent, costUsdCents: 0n } });
  for (const [key, opening, principal, cost, available, total] of [
    ['base', 20000n, 3244n, 13n, 16743n, 80159n],
    ['sellHalf', 20000n, 3244n, 13n, 16743n, 73794n],
    ['sellMiss', 20000n, 3244n, 13n, 16743n, 67431n],
    ['slippage', 20000n, 3270n, 13n, 16717n, 79879n],
    ['buyMiss', 35847n, 13872n, 49n, 21926n, 72781n],
    ['buyHalf', 27842n, 10741n, 39n, 17062n, 74262n],
  ]) {
    for (const path of [paths[key], paths[key].incumbent]) {
      const order = path.orders.find((o) => o.date === dates[1] && o.listingId === etf);
      assert.equal(order.filledUsdCents, principal, key);
      assert.equal(order.totalUsdCents, cost, key);
      assert.equal(path.days[0].cashUsdCents, opening, key);
      assert.equal(path.days[1].availableUsdCents, available, key);
      assert.equal(path.days[1].cashUsdCents, total, key);
      assert.equal(path.days[2].availableUsdCents, path.days[2].cashUsdCents, key);
    }
  }
  assert.equal(paths.base.days[1].positions[stock], undefined);
  assert.equal(paths.sellHalf.days[1].positions[stock].quantityMicros, 7992008n);
  assert.equal(paths.sellMiss.days[1].positions[stock].quantityMicros, 15984015n);
  assert.ok(paths.base.orders.some((o) => o.date === dates[2] && o.side === 'buy'));
});

test('common-share versions retain verified ETF comparison prices outside the tradable universe', () => {
  const input = example();
  const original = runTradingBacktest(input);
  input.strategy = freezeTradingStrategies({ ...plan, universe: 'us_common_120' })[2];
  const result = runTradingBacktest(input);
  assert.ok(result.paths.base.orders.length > 0);
  assert.ok(result.paths.base.orders.every((order) => order.listingId === stock));
  assert.deepEqual(result.paths.base.benchmark, original.paths.base.benchmark);
});

test('a verified US_ETC benchmark remains available to the three-market strategy', () => {
  const input = example();
  for (const { frame } of input.days)
    frame.listings.find((row) => row.symbol === 'INDEX').market = 'US_ETC';
  Object.assign(input.benchmark, { market: 'US_ETC', listingId: 'US_ETC:INDEX' });
  input.strategy = freezeTradingStrategies({ ...plan, universe: 'us_common_120' })[2];
  const original = runTradingBacktest(input);
  input.strategy = freezeTradingStrategies({ ...plan, universe: 'us_three_market_common_120' })[2];
  const result = runTradingBacktest(input);
  assert.ok(result.paths.base.orders.length > 0);
  assert.ok(result.paths.base.orders.every((order) => order.listingId === stock));
  assert.deepEqual(result.paths.base.benchmark, original.paths.base.benchmark);
});
