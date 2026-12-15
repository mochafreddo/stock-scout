import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runTradingBacktest } from '../scripts/trading-backtest.ts';
import {
  syntheticBacktestDays,
  syntheticBacktestInput,
} from '../scripts/trading-backtest-example.ts';
import { createTradingForward, runTradingForwardDay } from '../scripts/trading-forward.ts';
import { evaluateTradingStrategy, freezeTradingStrategies } from '../scripts/trading-strategy.ts';
import { rankTradingStudy, runTradingStudy } from '../scripts/trading-study.ts';

const universe = 'us_three_market_common_120';
const plan = { ...syntheticBacktestInput().strategy, universe };
function candidates(scope = 'sample') {
  return ['retain_uncertainty', 'complete_only'].flatMap((policy) =>
    freezeTradingStrategies({ ...plan, study: { policy, scope } }),
  );
}
test('eight fixed versions preserve the original four and separate sample evidence', () => {
  const versions = candidates();
  assert.equal(
    new Set(
      [...versions, ...candidates('full'), ...freezeTradingStrategies(plan)].map((v) => v.version),
    ).size,
    20,
  );
  assert.throws(
    () => freezeTradingStrategies({ ...versions[0], universe: 'us_common_120' }),
    RangeError,
  );
  const { frame } = syntheticBacktestInput().days[0];
  assert.equal(evaluateTradingStrategy(versions[2], frame).independent, false);
  assert.equal(evaluateTradingStrategy(candidates('full')[2], frame).independent, true);
});
function withGap(day) {
  const market = day.listing.markets[0];
  market.data.push({ ...market.data[0], symbol: 'B', isinCode: '' });
  for (const { batch } of day.candlePages) {
    const item = structuredClone(batch.data[0]);
    item.symbol = 'B';
    item.source.symbol = 'B';
    item.data.pop();
    batch.data.push(item);
  }
  day.retryCandlePages = structuredClone(day.candlePages);
  for (const { batch } of day.retryCandlePages) {
    batch.data = batch.data.slice(-1);
    batch.retrievedAt = batch.data[0].retrievedAt = `${day.date}T13:20:00Z`;
  }
}
test('only a successful repeat with persistent gaps permits the alternative to exclude B', () => {
  const days = syntheticBacktestDays();
  withGap(days[0]);
  const versions = candidates('full');
  const evaluate = (i) =>
    evaluateTradingStrategy(versions[i], syntheticBacktestInput(days).days[0].frame);
  assert.equal(evaluate(3).independent, true);
  assert.equal(evaluate(3).buySignals.length, 0);
  assert.equal(evaluate(7).buySignals.length, 1);
  assert.equal(evaluate(7).decisions.find((d) => d.listingId === 'NYSE:B').signal, 'excluded');
  for (const bad of [[], days[0].retryCandlePages.slice(1), days[0].candlePages]) {
    const original = days[0].retryCandlePages;
    days[0].retryCandlePages = bad;
    assert.equal(evaluate(7).independent, false);
    days[0].retryCandlePages = original;
  }
  days[0].retryCandlePages[0].batch.data[0].status = 'error';
  assert.equal(evaluate(7).independent, false);
});

function openingInput(days) {
  const input = syntheticBacktestInput(days);
  for (const d of input.days) d.availableAt = d.frame.session.startTime;
  return input;
}
test('current membership and next open are exploratory, never independent or forward evidence', () => {
  const days = syntheticBacktestDays();
  for (const day of days) {
    day.sampleUse = 'exploration';
    day.listing.basis = 'current_only';
    day.dailyOpens = day.prices.map((p) => ({ ...p, price: p.symbol === 'A' ? '10.5' : '21' }));
    day.quotes = [];
  }
  const input = {
    ...openingInput(days),
    strategy: candidates('full')[2],
    executionBasis: 'next_open',
  };
  const result = runTradingBacktest(input);
  assert.equal(result.paths.base.orders[0].referencePriceUsd, '10.5');
  assert.equal(result.paths.base.benchmark.orders[0].referencePriceUsd, '21');
  assert.equal(result.independent, false);
  assert.deepEqual(result.independentTrades, []);
  assert.ok(result.coverage[0].reasons.includes('SURVIVORSHIP_BIAS'));
  assert.throws(() => runTradingBacktest({ ...input, executionBasis: undefined }), RangeError);
  assert.throws(
    () => runTradingBacktest({ ...input, days: syntheticBacktestInput(days).days }),
    /after open/,
  );
  days[0].dailyOpens[0].availableAt = `${days[0].date}T14:00:00Z`;
  assert.throws(() => runTradingBacktest({ ...input, days: openingInput(days).days }), RangeError);
});

function directory(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'paired-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const stock = 'NYSE:A:US0123456789';
function forward(frame) {
  return {
    frame,
    date: frame.date,
    observedAt: frame.asOf,
    valuation: {
      krwPerUsdHundredths: '100000',
      cashTransferUsdCents: '0',
      marksUsd: { [stock]: frame.listings.find((r) => r.symbol === 'A').execution.price.price },
    },
    fillBps: { [stock]: 10000 },
    paused: false,
  };
}
test('a sample gap is observed, failed retry and reused first input are held', (t) => {
  const days = syntheticBacktestDays();
  withGap(days[0]);
  const dir = directory(t);
  const run = (strategy, path = directory(t)) => {
    const { frame } = syntheticBacktestInput(days).days[0];
    const settings = {
      source: 'synthetic',
      strategy,
      accountId: 'paper',
      initialKrw: '1000000',
      cashUsdCents: '100000',
      dates: [frame.date],
    };
    createTradingForward(path, settings);
    return runTradingForwardDay(path, settings, forward(frame));
  };
  assert.equal(run(candidates()[3], dir).status, 'held');
  assert.equal(run(candidates()[7]).status, 'traded');
  const date = syntheticBacktestInput(days).days[0].frame.completedDates[0];
  const reused = freezeTradingStrategies({
    ...candidates('full')[7],
    research: [{ from: date, through: date, experimentId: 'earlier' }],
  })[3];
  assert.equal(run(reused).status, 'missing_data');
  days[0].retryCandlePages = [];
  assert.equal(run(candidates()[7]).status, 'missing_data');
});

function studyInput(days = syntheticBacktestDays()) {
  const { benchmark, costs, days: history } = syntheticBacktestInput(days);
  return {
    plan,
    benchmark,
    costs,
    days: history.map((d) => ({ ...d, krwPerUsdHundredths: 100000n })),
    forward: history.map((d) => forward(d.frame)),
    scope: 'sample',
  };
}
test('one observation stream drives eight isolated books and four pairs without promotion', () => {
  const days = syntheticBacktestDays();
  withGap(days[0]);
  const input = studyInput(days);
  const result = runTradingStudy(input);
  assert.equal(result.pairs.length, 4);
  assert.deepEqual(result.ranking, []);
  assert.equal(new Set(result.candidates.map((c) => c.accountId)).size, 8);
  for (const c of result.candidates) {
    assert.equal(c.backtest.initialUsdCents, 100000n);
    assert.equal(Object.keys(c.backtest.paths).length, 6);
    assert.equal(c.report.days.length, 4);
    assert.equal(c.verdict, null);
    assert.equal(c.backtest.independent, false);
  }
  const pair = result.pairs[3];
  for (const extra of [pair.backtest, pair.forward]) {
    assert.equal(extra.count, 1);
    assert.equal(extra.netUsdCents, '-3241');
    assert.equal(extra.costUsdCents, '15');
    assert.equal(extra.winRate, 0);
    assert.equal(extra.averageHoldingDays, 1);
  }
  assert.notEqual(
    result.candidates[3].report.study.finalUsdCents,
    result.candidates[7].report.study.finalUsdCents,
  );
  assert.equal(result.candidates[7].report.study.closedTrades, 1);
  assert.equal(result.candidates[7].report.study.winRate, 0);
  assert.equal(result.candidates[3].report.study.buyHoldRate, 1 / 2);
  assert.equal(result.candidates[7].report.study.exclusionRate, 1 / 5);
  assert.equal(result.candidates[7].report.study.costUsdCents, '23');
});
test('the candidate list includes only passes, with inclusive similarity boundaries anchored to the leader', () => {
  const leader = {
    version: 'a',
    status: 'passed',
    excess: 5,
    drawdown: 10,
    downside: 2,
    worstStress: 1,
    relativeMomentum: true,
    completeOnly: false,
  };
  const other = { ...leader, version: 'b', excess: 4, drawdown: 12, worstStress: 2 };
  const failed = { ...leader, status: 'rejected', version: 'failed', excess: 100 };
  assert.deepEqual(rankTradingStudy([leader, failed, other]), ['b', 'a']);
  for (const change of [{ excess: 3.999 }, { drawdown: 12.001 }])
    assert.deepEqual(rankTradingStudy([leader, { ...other, ...change }]), ['a', 'b']);
});
test('an unverified full run or substituted observation cannot claim evidence, and short runs cannot pass', () => {
  const input = { ...studyInput(), scope: 'full' };
  assert.throws(() => runTradingStudy(input), /not ready/);
  input.readiness = { throughput: true, retention: true, universeFrozen: true };
  const result = runTradingStudy(input);
  assert.deepEqual(result.ranking, []);
  for (const c of result.candidates) {
    assert.equal(c.verdict.reason, 'period');
    const trades = c.strategy.rule === 'breakout' ? 1 : 0;
    assert.equal(c.verdict.trades, trades);
    assert.equal(c.verdict.forwardTrades, trades);
  }
  input.forward[0].frame = structuredClone(input.forward[1].frame);
  assert.throws(() => runTradingStudy(input), /Incomparable/);
});
test('failed retry blocks both comparisons, preserving the failed observation', () => {
  const days = syntheticBacktestDays();
  withGap(days[0]);
  days[0].retryCandlePages[0].batch.error = 'FAILED';
  const result = runTradingStudy(studyInput(days));
  for (const pair of result.pairs) {
    assert.equal(pair.forward, null);
    assert.equal(pair.backtest, null);
  }
  for (const c of result.candidates) {
    assert.equal(c.report.days[0].status, 'missing_data');
    assert.equal(c.performance, null);
  }
});
test('a held stock with repeated gaps remains valued and may reenter after recovery', (t) => {
  const days = syntheticBacktestDays();
  const gap = days[1];
  for (const { batch } of gap.candlePages) batch.data[0].data.pop();
  gap.retryCandlePages = structuredClone(gap.candlePages);
  for (const { batch } of gap.retryCandlePages)
    batch.retrievedAt = batch.data[0].retrievedAt = `${gap.date}T13:20:00Z`;
  const input = studyInput(days);
  const result = runTradingStudy(input);
  const c = result.candidates[6];
  assert.equal(c.records[1].observed, true);
  assert.equal(c.records[1].orders.length, 0);
  assert.deepEqual(c.records[1].positions, c.records[0].positions);
  assert.equal(c.records[2].decisions.find((d) => d.listingId === stock).signal, 'entry');
  assert.equal(c.backtest.paths.base.days[1].positions[stock].entryDate, days[0].date);
  assert.equal(c.records[1].risk.measuredStage, 0);
  const path = directory(t);
  const settings = {
    source: 'synthetic',
    strategy: c.strategy,
    accountId: 'paper',
    initialKrw: '1000000',
    cashUsdCents: '100000',
    dates: days.map((d) => d.date),
  };
  createTradingForward(path, settings);
  runTradingForwardDay(path, settings, input.forward[0]);
  input.forward[1].valuation.marksUsd = {};
  assert.equal(runTradingForwardDay(path, settings, input.forward[1]).status, 'account_missing');
});

test('batch or pagination errors cannot masquerade as 120 clean bars', () => {
  const days = syntheticBacktestDays();
  days[0].candlePages[0].batch.error = 'FAILED';
  const result = runTradingStudy(studyInput(days));
  assert.equal(result.candidates[6].report.days[0].status, 'missing_data');
  assert.equal(result.candidates[6].performance, null);
});
test('the synthetic 100-stock sample runs through replay, fills and reports without independent credit', () => {
  const days = syntheticBacktestDays();
  for (const day of days) {
    const market = day.listing.markets[0];
    for (let i = 1; i < 100; i++) {
      const symbol = `S${i}`;
      market.data.push({ ...market.data[0], symbol, isinCode: '' });
      for (const { batch } of day.candlePages) {
        const item = batch.data[0];
        batch.data.push({ ...item, symbol, source: { ...item.source, symbol } });
      }
      for (const rows of [day.prices, day.quotes, day.conditions])
        rows.push({ ...rows[0], symbol, isinCode: null });
    }
  }
  const input = studyInput(days);
  for (const obs of input.forward)
    for (let i = 1; i < 100; i++) {
      const id = `NYSE:S${i}`;
      obs.fillBps[id] = 10000;
      obs.valuation.marksUsd[id] = obs.valuation.marksUsd[stock];
    }
  const result = runTradingStudy(input);
  assert.equal(result.candidates[6].report.days[0].evidence.decisions.length, 101);
  assert.equal(result.candidates[6].records[0].orders.length, 5);
  assert.equal(result.candidates[6].backtest.independentTrades.length, 0);
  assert.deepEqual(result.ranking, []);
});

test('the frame must match even at the same instant', () => {
  const input = studyInput();
  input.forward[0].frame = structuredClone(input.forward[0].frame);
  input.forward[0].frame.listings[0].execution.price.price = '11';
  assert.throws(() => runTradingStudy(input), /Incomparable/);
});
test('a missing valuation stops the forward books without discarding the backtest', () => {
  const input = studyInput();
  input.forward[1].valuation = null;
  const result = runTradingStudy(input);
  assert.ok(
    result.candidates.every(
      (c) =>
        c.records.length === 2 &&
        c.records[1].status === 'account_missing' &&
        c.performance &&
        !c.report.study,
    ),
  );
});
test('an outage after entry preserves other observations even without a backtest mark', () => {
  const input = studyInput();
  const row = input.days[1].frame.listings.find((r) => r.symbol === 'A');
  row.execution = null;
  row.pageFailure = true;
  const c = runTradingStudy(input).candidates[6];
  assert.equal(c.backtest, null);
  assert.equal(c.records[1].status, 'missing_data');
  assert.equal(c.records[1].risk.measuredStage, 0);
  assert.equal(c.records.length, 4);
});
test('an opening fill cannot use a history page recovered after the open', () => {
  const days = syntheticBacktestDays();
  for (const day of days) day.dailyOpens = day.prices;
  days[0].candlePages[0].batch.data[0].retrievedAt = days[0].candlePages[0].batch.retrievedAt =
    '2025-09-15T13:40:00Z';
  assert.throws(
    () =>
      runTradingBacktest({
        ...openingInput(days),
        strategy: candidates()[2],
        executionBasis: 'next_open',
      }),
    /after open/,
  );
});
test('dividends and splits apply once to old shares, including the benchmark and attributed buys', () => {
  const days = syntheticBacktestDays();
  withGap(days[0]);
  const input = studyInput(days);
  input.days[1].actions = [stock, 'NYSE:INDEX'].map((listingId) => ({
    listingId,
    id: listingId,
    dividendUsd: '1',
    splitFrom: 1n,
    splitTo: 2n,
  }));
  const result = runTradingStudy(input);
  const c = result.candidates[7];
  assert.equal(c.backtest.paths.base.days[1].dividendsUsdCents, 1598n);
  assert.equal(c.backtest.paths.base.benchmark.days[1].dividendsUsdCents, 4992n);
  assert.equal(c.records[1].cashUsdCents, String(c.backtest.paths.base.days[1].cashUsdCents));
  assert.equal(c.report.study.closedTrades, 1);
  assert.equal(
    result.pairs[3].forward.netUsdCents,
    String(BigInt(c.records[1].cashUsdCents) - 100000n),
  );
  assert.deepEqual(result.pairs[3].backtest, result.pairs[3].forward);
});
test('a dividend during a price outage is credited once without aborting other books', () => {
  const input = studyInput();
  const row = input.days[1].frame.listings.find((r) => r.symbol === 'A');
  row.execution = null;
  row.pageFailure = true;
  input.days[1].actions = [
    { id: 'D', listingId: stock, dividendUsd: '1', splitFrom: 1n, splitTo: 1n },
  ];
  const result = runTradingStudy(input);
  const c = result.candidates[6];
  assert.equal(c.backtest, null);
  assert.equal(c.records[1].cashUsdCents, '85590');
  assert.equal(c.records[1].status, 'missing_data');
  assert.ok(result.candidates[0].backtest);
});
test('missing benchmark prices cannot bypass event validation on later dates', () => {
  const input = studyInput();
  input.days[0].frame.listings.find((r) => r.symbol === 'INDEX').execution = null;
  const event = { id: 'D', listingId: stock, dividendUsd: '1', splitFrom: 1n, splitTo: 1n };
  input.days[1].actions = [event];
  input.days[2].actions = [{ ...event }];
  assert.throws(() => runTradingStudy(input), /Invalid corporate action/);
  input.days[2].actions = [];
  input.days[1].availableAt = '2025-09-16T15:00:00Z';
  assert.throws(() => runTradingStudy(input), /Unconfirmed corporate actions/);
});
