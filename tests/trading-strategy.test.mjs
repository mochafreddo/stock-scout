import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candleQuery } from '../scripts/toss-candles.ts';
import { allocatePortfolio } from '../scripts/trading-portfolio.ts';
import { replayTradingHistory } from '../scripts/trading-replay.ts';
import {
  compareTradingStrategies,
  evaluateTradingStrategy,
  freezeTradingStrategies,
} from '../scripts/trading-strategy.ts';

function plan() {
  return {
    from: '2025-01-01',
    through: '2026-03-31',
    decisionDates: ['2025-12-31', '2026-03-31'],
    evaluation: 'return_improvement',
    research: [{ experimentId: 'trial-1', from: '2023-01-01', through: '2024-01-31' }],
  };
}

test('locks four distinct hypotheses and reproduces each version from its original inputs', () => {
  const input = plan();
  const candidates = freezeTradingStrategies(input);
  assert.deepEqual(
    candidates.map(({ rule, relativeMomentum }) => [rule, relativeMomentum]),
    [
      ['pullback', false],
      ['pullback', true],
      ['breakout', false],
      ['breakout', true],
    ],
  );
  const versions = candidates.map(({ version }) => version);
  assert.equal(new Set(versions).size, 4);
  input.research[0].through = '2024-02-29';
  input.decisionDates.pop();
  assert.deepEqual(candidates, freezeTradingStrategies(plan()));
  assert.throws(() => {
    candidates[0].research[0].through = '2024-03-31';
  }, TypeError);
  assert.throws(() => {
    candidates[0].decisionDates.pop();
  }, TypeError);
  assert.throws(() => {
    candidates[0].feeBps = 80;
  }, TypeError);
  for (const change of [
    { feeBps: 8 },
    { maxSpreadBps: 100 },
    { maxPriceMoveBps: 600 },
    { maxAgeSeconds: 120 },
    { minimumTurnoverUsd: 12 },
    { evaluation: 'risk_reduction' },
    { from: '2024-12-31' },
    { research: input.research },
    { decisionDates: ['2026-03-31'] },
    { exitDays: 14 },
  ]) {
    assert.notEqual(freezeTradingStrategies({ ...plan(), ...change })[0].version, versions[0]);
  }
});

test('a modified version cannot claim an overlapping research period or an unbounded review', () => {
  const trial = plan().research[0];
  for (const change of [
    { research: [trial, { ...trial, experimentId: 'edit', through: '2025-01-01' }], exitDays: 7 },
    { research: [{ ...trial, experimentId: ' ' }] },
    { research: [trial, trial] },
    { research: [{ ...trial, through: '2023-02-29' }] },
    { from: '2026-05-01' },
    { decisionDates: [] },
    { decisionDates: ['2025-12-31', '2025-12-31', '2026-03-31'] },
    { decisionDates: ['2025-12-31'] },
    { decisionDates: ['2024-12-31', '2026-03-31'] },
    { evaluation: 'best_after_replay' },
    { maxAgeSeconds: NaN },
    { feeBps: -1 },
    { maxSpreadBps: null },
    { minimumTurnoverUsd: Infinity },
    { exitDays: 0 },
    { breakoutDays: 120 },
  ])
    assert.throws(() => freezeTradingStrategies({ ...plan(), ...change }), RangeError);
});

const date = '2025-09-30';
const asOf = '2025-09-30T13:45:00Z';
const retrievedAt = '2025-09-30T13:00:00Z';
const evidence = { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' };

function replay(sampleUse = 'untouched') {
  const closed = [];
  const calendar = [];
  for (let i = 0; closed.length < 120; i++) {
    const day = new Date(Date.UTC(2025, 8, 30 - i));
    const text = day.toISOString().slice(0, 10);
    const open = day.getUTCDay() % 6 !== 0;
    if (i > 0 && open) closed.push(text);
    calendar.push({
      source: { provider: 'tossinvest', endpoint: '/api/v1/market-calendar/US', date: text },
      retrievedAt,
      status: 'success',
      omissions: [],
      data: [
        {
          today: {
            date: text,
            regularMarket: open
              ? { startTime: `${text}T13:30:00Z`, endTime: `${text}T20:00:00Z` }
              : null,
          },
        },
      ],
    });
  }
  const tails = {
    H: [102, 101, 105],
    G: [101],
    F: [100],
    E: [90],
    D: [120, 110, 112],
    C: [110],
    B: [105],
    A: [105],
  };
  const identities = Object.keys(tails).map((symbol) => ({
    symbol,
    market: 'NYSE',
    isinCode: symbol === 'E' ? 'US1234567890' : null,
  }));
  const markets = ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'].map((market) => ({
    source: { provider: 'tossinvest', endpoint: '/api/v1/stocks/all', market, status: 'ACTIVE' },
    retrievedAt,
    status: 'success',
    omissions: [],
    data: identities
      .filter((item) => item.market === market)
      .map(({ symbol, isinCode }) => ({
        symbol,
        name: `Synthetic ${symbol}`,
        isinCode: isinCode ?? '',
        securityType: 'STOCK',
        isCommonShare: true,
      })),
  }));
  const candlePages = [closed.slice(0, 100), closed.slice(100)].map((dates) => {
    const through = dates[0];
    const source = { provider: 'tossinvest', endpoint: '/api/v1/candles' };
    const data = identities.map(({ symbol, market }) => ({
      symbol,
      status: 'success',
      omissions: [],
      retrievedAt,
      page: { nextBefore: null },
      source: {
        ...source,
        market,
        ...candleQuery(symbol, ['1d', 'count=100', 'adjusted=true', `date=${through}`]).source,
      },
      data: dates.map((text) => {
        const close = String(tails[symbol].at(-1 - closed.indexOf(text)) ?? 100);
        return {
          timestamp: `${text}T04:00:00Z`,
          openPrice: close,
          highPrice: close,
          lowPrice: close,
          closePrice: close,
          volume: '20000',
          currency: 'USD',
        };
      }),
    }));
    return { through, batch: { source, retrievedAt, data, error: null } };
  });
  const observations = identities.map((item) => ({
    ...item,
    source: 'synthetic',
    availableAt: asOf,
    sourceTime: asOf,
    currency: 'USD',
    session: 'regular',
    price: String(tails[item.symbol].at(-1)),
  }));
  const day = {
    date,
    sampleUse,
    listing: { date, basis: 'point_in_time', markets },
    calendar,
    candlePages,
    prices: observations,
    quotes: observations.map((item) => ({ ...item, bid: item.price, ask: item.price })),
    conditions: identities.map((item) => ({
      ...item,
      source: 'synthetic',
      availableAt: asOf,
      buy: true,
      sell: true,
      orderableUntil: '2025-09-30T19:00:00Z',
    })),
  };
  return replayTradingHistory({ through: date, cutoffs: [{ date, asOf }], evidence }, () => ({
    days: [day],
    disclosures: [],
  })).frames[0];
}

test('replay through ranked allocation compares pullbacks and breakouts with and without a peer filter', () => {
  const frame = replay();
  assert.equal(frame.coverage, 'independent');
  const results = compareTradingStrategies(plan(), frame);
  assert.deepEqual(
    results.map((row) => row.buySignals.map((signal) => signal.listingId)),
    [
      ['NYSE:H', 'NYSE:D'],
      ['NYSE:H', 'NYSE:D'],
      ['NYSE:C', 'NYSE:A', 'NYSE:B', 'NYSE:H', 'NYSE:G'],
      ['NYSE:C', 'NYSE:A', 'NYSE:B', 'NYSE:H'],
    ],
  );
  const filtered = results[3];
  assert.deepEqual(filtered.buySignals[0], { listingId: 'NYSE:C', score: 1000 });
  assert.equal(
    filtered.decisions.find((row) => row.listingId === 'NYSE:G').reason,
    'relative_momentum',
  );
  assert.equal(filtered.decisions.find((row) => row.listingId === 'NYSE:F').signal, 'none');
  for (const row of results) {
    assert.deepEqual(row.sellListingIds, ['NYSE:E:US1234567890']);
    assert.equal(row.decisions.find((item) => item.signal === 'exit').reason, 'close_below_range');
  }
  const allocation = allocatePortfolio(
    {
      cashKrw: 0n,
      cashUsdCents: 100000n,
      availableUsdCents: 100000n,
      krwPerUsdHundredths: 130000n,
      holdings: [],
      reservations: [],
      triggeredConditions: [],
    },
    filtered.buySignals,
    BigInt(filtered.strategy.feeBps),
  );
  assert.deepEqual(allocation.allocations[0], {
    listingId: 'NYSE:C',
    amountUsdCents: 16000n,
    feeUsdCents: 8n,
  });
});

test('separates exploration, previously used bars and out-of-window replay from independent evidence', () => {
  const frame = replay();
  const evaluate = (input, day = frame) => compareTradingStrategies(input, day)[0];
  assert.equal(evaluate(plan()).independent, true);
  for (const [input, day, reason] of [
    [plan(), replay('exploration'), 'SAMPLE_NOT_INDEPENDENT'],
    [{ ...plan(), from: '2025-10-01' }, frame, 'OUTSIDE_VALIDATION'],
    [
      {
        ...plan(),
        from: date,
        research: [{ experimentId: 'revision', from: '2025-09-29', through: '2025-09-29' }],
      },
      frame,
      'RESEARCH_BAR_REUSED',
    ],
    [
      plan(),
      { ...frame, coverage: 'exploratory', reasons: ['DAILY_OPEN_ONLY'] },
      'DAILY_OPEN_ONLY',
    ],
  ]) {
    const result = evaluate(input, day);
    assert.equal(result.independent, false);
    assert.ok(result.reasons.includes(reason));
  }
});

test('unconfirmed eligibility, time and identity cannot create signals or influence peer ranks', () => {
  const frame = replay();
  const target = frame.listings.find((row) => row.symbol === 'C');
  for (const damage of [
    (row) => {
      row.bars.at(-1).availableAt = '2025-09-30T13:45:00.000001Z';
    },
    (row) => {
      row.bars.at(-1).date = date;
    },
    (row) => {
      row.bars.at(-1).timestamp = '2025-09-30T04:00:00Z';
    },
    (row) => {
      row.bars.at(-1).inProgress = true;
    },
    (row) => {
      row.bars.at(-1).completion = 'incomplete';
    },
    (row) => {
      row.bars[0].currency = 'KRW';
    },
    (row) => {
      row.bars.pop();
    },
    (row) => {
      row.bars[0] = row.bars[1];
    },
    (row) => {
      row.eligibility = { eligible: false, reason: 'INSUFFICIENT_HISTORY' };
      row.bars = [];
    },
  ]) {
    const broken = structuredClone(target);
    damage(broken);
    const result = compareTradingStrategies(plan(), { ...frame, listings: [broken] })[2];
    assert.equal(result.independent, false);
    assert.deepEqual(result.buySignals, []);
    assert.equal(result.decisions[0].signal, 'unavailable');
  }
  for (const change of [
    { universe: 'unconfirmed' },
    { asOf: '2025-09-29T13:45:00Z' },
    { listings: [target, target] },
  ]) {
    const result = compareTradingStrategies(plan(), { ...frame, ...change })[2];
    assert.equal(result.independent, false);
    assert.deepEqual(result.buySignals, []);
    assert.deepEqual(result.sellListingIds, []);
  }
});

test('enforces exact price, spread and source age limits without changing the candle signal', () => {
  const frame = replay();
  const listing = frame.listings.find((row) => row.symbol === 'C');
  const { price, quote } = listing.execution;
  const run = (execution) =>
    compareTradingStrategies(
      { ...plan(), maxSpreadBps: 100, maxPriceMoveBps: 100 },
      { ...frame, listings: [{ ...listing, execution }] },
    )[2];
  const boundary = {
    ...listing.execution,
    price: { ...price, price: '111.1', sourceTime: '2025-09-30T13:44:30Z' },
    quote: { ...quote, bid: '110', ask: '111.1' },
  };
  assert.equal(run(boundary).buySignals.length, 1);
  for (const [execution, reason] of [
    [null, 'EXECUTION_UNCONFIRMED'],
    [{ ...boundary, price: { ...price, price: '108.8999999999999999999' } }, 'PRICE_MOVE'],
    [{ ...boundary, quote: { ...boundary.quote, ask: '111.100000000000001' } }, 'SPREAD'],
    [
      { ...boundary, quote: { ...quote, sourceTime: '2025-09-30T13:44:29.999999Z' } },
      'STALE_MARKET',
    ],
    [
      { ...boundary, price: { ...price, sourceTime: '2025-09-30T13:45:00.000001Z' } },
      'EXECUTION_UNCONFIRMED',
    ],
  ]) {
    const result = run(execution);
    assert.deepEqual(result.buySignals, []);
    assert.equal(result.decisions[0].signal, 'entry');
    assert.equal(result.decisions[0].hold, reason);
  }
  const illiquid = compareTradingStrategies({ ...plan(), minimumTurnoverUsd: 3000000 }, frame)[2];
  assert.deepEqual(illiquid.buySignals, []);
  assert.equal(illiquid.decisions.find((row) => row.listingId === 'NYSE:C').reason, 'liquidity');
  assert.deepEqual(illiquid.sellListingIds, ['NYSE:E:US1234567890']);
});

test('a saved candidate reproduces the same decisions across input order and conflicting or failed AI opinions', () => {
  const frame = replay();
  const input = plan();
  const result = compareTradingStrategies(input, frame)[1];
  const saved = JSON.parse(JSON.stringify(result.strategy));
  for (const opinion of ['buy', 'sell', 'unavailable']) {
    const other = { ...frame, aiOpinion: opinion, listings: frame.listings.toReversed() };
    assert.deepEqual(evaluateTradingStrategy(saved, other), result);
    assert.deepEqual(compareTradingStrategies({ ...input, aiOpinion: opinion }, other)[1], result);
  }
  for (const edit of [
    { feeBps: 12 },
    { relativeMomentum: false },
    { research: [] },
    { allocation: 'full' },
    { version: 'alias' },
  ]) {
    assert.throws(() => evaluateTradingStrategy({ ...saved, ...edit }, frame), /version/);
  }
});

test('signals identify the completed day and reference close, including an exit held for missing quotes', () => {
  const frame = replay();
  const exit = frame.listings.find((row) => row.symbol === 'E');
  exit.execution = null;
  const result = compareTradingStrategies(plan(), frame)[0];
  const sell = result.decisions.find((row) => row.listingId === 'NYSE:E:US1234567890');
  assert.equal(sell.signalDate, '2025-09-29');
  assert.equal(sell.referenceClose, '90');
  assert.equal(sell.hold, 'EXECUTION_UNCONFIRMED');
  assert.deepEqual(result.sellListingIds, []);
  assert.equal(result.independent, false);
  const changed = frame.listings.find((row) => row.symbol === 'H');
  changed.bars.at(-61).closePrice = '100.9';
  const [plain, filtered] = compareTradingStrategies(plan(), frame);
  assert.deepEqual(
    plain.buySignals.map((row) => row.listingId),
    ['NYSE:H', 'NYSE:D'],
  );
  assert.deepEqual(
    filtered.buySignals.map((row) => row.listingId),
    ['NYSE:D'],
  );
});

test('rejects impossible trend windows and a decision date outside the quarter-end extension schedule', () => {
  for (const change of [
    { trendDays: 2 },
    { decisionDates: ['2025-12-31', '2026-01-01', '2026-03-31'] },
    { decisionDates: ['2025-06-30', '2026-03-31'] },
  ]) {
    assert.throws(() => freezeTradingStrategies({ ...plan(), ...change }), RangeError);
  }
});

test('missing peers preserve certain momentum entries, boundary ties and independent exits', () => {
  const frame = replay();
  frame.listings.find(({ symbol }) => symbol === 'G').bars = [];
  const filtered = compareTradingStrategies(plan(), frame)[3];
  assert.deepEqual(
    filtered.buySignals.map(({ listingId }) => listingId),
    ['NYSE:C', 'NYSE:A', 'NYSE:B', 'NYSE:H'],
  );
  assert.deepEqual(filtered.sellListingIds, ['NYSE:E:US1234567890']);
  assert.equal(filtered.independent, false);
  frame.listings.find(({ symbol }) => symbol === 'F').bars = [];
  const uncertain = compareTradingStrategies(plan(), frame)[3];
  assert.deepEqual(
    uncertain.buySignals.map(({ listingId }) => listingId),
    ['NYSE:C'],
  );
  assert.deepEqual(uncertain.sellListingIds, filtered.sellListingIds);
  assert.deepEqual(
    uncertain.decisions
      .filter(({ reason }) => reason === 'MOMENTUM_UNCONFIRMED')
      .map(({ listingId }) => listingId),
    ['NYSE:A', 'NYSE:B', 'NYSE:H'],
  );
});

test('common-only versions require the same completed sessions and keep ETFs outside the ranking', () => {
  const original = freezeTradingStrategies(plan())[2];
  const common = freezeTradingStrategies({ ...plan(), universe: 'us_common_120' })[2];
  assert.notEqual(common.version, original.version);
  const frame = replay();
  const a = frame.listings.find((row) => row.symbol === 'A');
  const decision = () =>
    evaluateTradingStrategy(common, frame).decisions.find((d) => d.listingId === 'NYSE:A');
  assert.equal(decision().signal, 'entry');
  a.securityType = 'FOREIGN_ETF';
  assert.equal(decision().signal, 'excluded');
  a.securityType = 'STOCK';
  const oldest = a.bars.shift();
  assert.equal(decision().signal, 'unavailable');
  a.firstTradingDay = a.bars[0].date;
  assert.equal(decision().signal, 'excluded');
  a.firstTradingDay = oldest.date;
  assert.equal(decision().signal, 'unavailable');
  a.bars.unshift(oldest);
  assert.equal(decision().signal, 'entry');
  oldest.date = '2025-01-02';
  oldest.timestamp = '2025-01-02T20:00:00Z';
  assert.equal(decision().signal, 'unavailable');
});

test('confirmed ETF exclusions do not invalidate a common-share day or excuse other missing evidence', () => {
  const frame = replay();
  const common = freezeTradingStrategies({ ...plan(), universe: 'us_common_120' })[2];
  const peer = frame.listings[0];
  peer.securityType = 'ETF';
  peer.eligibility = { eligible: false, reason: 'ETF_ELIGIBILITY_UNCONFIRMED' };
  peer.bars = [];
  frame.coverage = 'exploratory';
  frame.reasons = ['LISTING_ELIGIBILITY_UNCONFIRMED'];
  assert.equal(evaluateTradingStrategy(common, frame).independent, true);
  frame.reasons.push('SAMPLE_NOT_INDEPENDENT');
  assert.equal(evaluateTradingStrategy(common, frame).independent, false);
});

test('three-market version excludes US_ETC entries and gaps before ranking but keeps exits', () => {
  const version = freezeTradingStrategies({ ...plan(), universe: 'us_three_market_common_120' })[3];
  const common = freezeTradingStrategies({ ...plan(), universe: 'us_common_120' })[3];
  assert.notEqual(version.version, common.version);
  const frame = replay();
  const original = evaluateTradingStrategy(common, frame);
  const entry = original.buySignals[0].listingId;
  const exit = original.sellListingIds[0];
  const peer = frame.listings.find((row) => row.symbol === entry.split(':')[1]);
  peer.market = 'US_ETC';
  frame.listings.find((row) => row.symbol === exit.split(':')[1]).market = 'US_ETC';
  const result = evaluateTradingStrategy(version, frame);
  assert.ok(result.sellListingIds.includes(exit.replace('NYSE:', 'US_ETC:')));
  assert.ok(result.buySignals.every((signal) => !signal.listingId.startsWith('US_ETC:')));
  peer.bars = [];
  peer.eligibility = { eligible: false, reason: 'INSUFFICIENT_HISTORY' };
  frame.coverage = 'exploratory';
  frame.reasons = ['LISTING_ELIGIBILITY_UNCONFIRMED'];
  const missing = evaluateTradingStrategy(version, frame);
  assert.equal(missing.independent, true);
  assert.deepEqual(missing.buySignals, result.buySignals);
  assert.ok(missing.buySignals.length > 0);
});

test('three-market momentum preserves tied entries and identifies the missing competitor', () => {
  const version = freezeTradingStrategies({ ...plan(), universe: 'us_three_market_common_120' })[3];
  const frame = replay();
  frame.listings.find((row) => row.symbol === 'G').bars = [];
  const result = evaluateTradingStrategy(version, frame);
  assert.deepEqual(
    result.buySignals.map((s) => s.listingId),
    ['NYSE:C', 'NYSE:A', 'NYSE:B', 'NYSE:H'],
  );
  for (const signal of result.buySignals) assert.deepEqual(signal.uncertainListingIds, ['NYSE:G']);
});
