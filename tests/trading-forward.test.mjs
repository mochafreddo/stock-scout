import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { candleQuery } from '../scripts/toss-candles.ts';
import {
  createTradingForward,
  readTradingForward,
  runTradingForwardDay,
} from '../scripts/trading-forward.ts';
import { replayTradingHistory } from '../scripts/trading-replay.ts';
import { freezeTradingStrategies } from '../scripts/trading-strategy.ts';
import { pairContenders, waitForContenders } from './trading-sqlite-contention.mjs';

const dates = ['2025-09-22', '2025-09-23', '2025-09-24', '2025-09-25', '2025-09-26'];
const strategies = freezeTradingStrategies({
  from: dates[0],
  through: '2026-09-30',
  decisionDates: ['2026-09-30'],
  evaluation: 'return_improvement',
  research: [],
});
const plan = {
  source: 'synthetic',
  strategy: strategies[2],
  accountId: 'paper',
  initialKrw: '1000000',
  cashUsdCents: '100000',
  dates,
};
const listingId = 'NYSE:A';

function start(t, settings = plan) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'forward-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  createTradingForward(directory, settings);
  return directory;
}

function day(index, closes = [], fillBps = 10000) {
  const date = dates[index];
  const asOf = `${date}T13:45:00Z`;
  const retrievedAt = `${date}T13:00:00Z`;
  const source = { provider: 'tossinvest', endpoint: '/api/v1/candles' };
  const history = [];
  const calendar = [];
  for (let i = 0; history.length < 120; i++) {
    const when = new Date(Date.parse(date) - i * 86400000);
    const text = when.toISOString().slice(0, 10);
    const open = when.getUTCDay() % 6 !== 0;
    if (i && open) history.push(text);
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
  const candlePages = [history.slice(0, 100), history.slice(100)].map((rows) => {
    const through = rows[0];
    const data = rows.map((text) => {
      const close = String(closes.at(-1 - history.indexOf(text)) ?? 99);
      return {
        timestamp: `${text}T04:00:00Z`,
        openPrice: close,
        highPrice: close,
        lowPrice: close,
        closePrice: close,
        volume: '20000',
        currency: 'USD',
      };
    });
    const page = {
      symbol: 'A',
      status: 'success',
      omissions: [],
      retrievedAt,
      page: { nextBefore: null },
      data,
      source: {
        ...source,
        market: 'NYSE',
        ...candleQuery('A', ['1d', 'count=100', 'adjusted=true', `date=${through}`]).source,
      },
    };
    return { through, batch: { source, retrievedAt, data: [page], error: null } };
  });
  const markets = ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'].map((market) => ({
    source: { provider: 'tossinvest', endpoint: '/api/v1/stocks/all', market, status: 'ACTIVE' },
    retrievedAt,
    status: 'success',
    omissions: [],
    data:
      market === 'NYSE'
        ? [{ symbol: 'A', name: 'A', isinCode: '', securityType: 'STOCK', isCommonShare: true }]
        : [],
  }));
  const price = String(closes.at(-1) ?? 99);
  const observation = {
    symbol: 'A',
    market: 'NYSE',
    isinCode: null,
    source: 'synthetic',
    availableAt: asOf,
    sourceTime: asOf,
    currency: 'USD',
    session: 'regular',
  };
  const evidence = { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' };
  const {
    frames: [frame],
  } = replayTradingHistory({ through: date, cutoffs: [{ date, asOf }], evidence }, () => ({
    disclosures: [],
    days: [
      {
        date,
        sampleUse: 'untouched',
        listing: { date, basis: 'point_in_time', markets },
        calendar,
        candlePages,
        prices: [{ ...observation, price }],
        quotes: [{ ...observation, bid: price, ask: price }],
        conditions: [
          { ...observation, buy: true, sell: true, orderableUntil: `${date}T19:00:00Z` },
        ],
      },
    ],
  }));
  return {
    date,
    observedAt: asOf,
    frame,
    valuation: {
      krwPerUsdHundredths: '100000',
      cashTransferUsdCents: '0',
      marksUsd: { [listingId]: price },
    },
    fillBps: { [listingId]: fillBps },
    paused: false,
  };
}

test('daily synthetic example records a completed close and a single allocated buy on restart', (t) => {
  const directory = start(t);
  const input = day(0, [100]);
  const result = runTradingForwardDay(directory, plan, input);
  assert.equal(result.status, 'traded');
  assert.equal(result.decisions[0].signalDate, '2025-09-19');
  assert.deepEqual(result.orders, [
    {
      listingId,
      side: 'buy',
      status: 'filled',
      referencePriceUsd: '100',
      plannedUsdCents: '16000',
      amountUsdCents: '16000',
      feeUsdCents: '8',
      quantityMicros: '1598401',
    },
  ]);
  assert.equal(result.cashUsdCents, '83992');
  assert.throws(() => runTradingForwardDay(directory, plan, input), /date/);
  const saved = readTradingForward(directory);
  assert.deepEqual(saved.days, [result]);
  assert.deepEqual(saved.observedDates, [dates[0]]);
  assert.equal(saved.actualAcceptance, false);
  assert.deepEqual(saved.completedTrades, []);
});

test('unfilled entry, partial buys and partial exits count once only on final liquidation', (t) => {
  const directory = start(t);
  const closes = [100, 101, 102, 95, 94];
  const run = (i, bps) =>
    runTradingForwardDay(directory, plan, day(i, closes.slice(0, i + 1), bps));
  const none = run(0, 0);
  assert.equal(none.orders[0].status, 'unfilled');
  assert.deepEqual(none.positions, []);
  assert.equal(none.cashUsdCents, '100000');
  const entry = run(1, 5000);
  assert.equal(entry.orders[0].status, 'partial');
  assert.equal(entry.cashUsdCents, '91996');
  const add = run(2, 10000);
  assert.equal(add.positions.length, 1);
  assert.equal(add.positions[0].enteredAt, entry.observedAt);
  const exit = run(3, 5000);
  assert.equal(exit.orders[0].side, 'sell');
  assert.equal(exit.orders[0].status, 'partial');
  assert.deepEqual(readTradingForward(directory).completedTrades, []);
  const flat = run(4, 10000);
  assert.deepEqual(flat.positions, []);
  assert.equal(flat.orders[0].plannedQuantityMicros, exit.positions[0].quantityMicros);
  assert.deepEqual(readTradingForward(directory).completedTrades, [
    { listingId, enteredAt: entry.observedAt, exitedAt: flat.observedAt },
  ]);
});

test('coverage excludes missing quotes, late attempts, pauses and reused samples without backfill', (t) => {
  const directory = start(t);
  const run = (input) => runTradingForwardDay(directory, plan, input);
  assert.equal(run(day(0)).status, 'no_signal');
  const missing = day(1, [100]);
  missing.frame.listings[0].execution = null;
  assert.equal(run(missing).status, 'missing_data');
  const late = day(2, [101]);
  late.observedAt = `${dates[2]}T13:50:00Z`;
  assert.equal(run(late).status, 'missed');
  assert.throws(() => run(day(2, [101])), /date/);
  assert.equal(run({ ...day(3, [102]), paused: true }).status, 'paused');
  const reused = day(4, [103]);
  reused.frame.coverage = 'exploratory';
  reused.frame.reasons.push('SAMPLE_NOT_INDEPENDENT');
  assert.equal(run(reused).status, 'missing_data');
  const saved = readTradingForward(directory);
  assert.deepEqual(
    saved.days.flatMap((d) => d.orders),
    [],
  );
  assert.deepEqual(saved.observedDates, [dates[0]]);
  assert.deepEqual(saved.days.at(-1).reasons, ['SAMPLE_NOT_INDEPENDENT']);
  assert.equal(saved.days.at(-1).cashUsdCents, '100000');
});

test('a transfer and rebound do not release a persisted buy stop, review permits resumption', (t) => {
  const directory = start(t);
  function run(index, fx, transfer = '0', review) {
    const input = day(index, [100]);
    input.valuation.krwPerUsdHundredths = fx;
    input.valuation.cashTransferUsdCents = transfer;
    return runTradingForwardDay(directory, plan, { ...input, review });
  }
  const loss = run(0, '80000');
  assert.equal(loss.status, 'risk_restricted');
  assert.equal(loss.risk.stage, 20);
  assert.deepEqual(loss.orders, []);
  const rebound = run(1, '100000', '10000');
  assert.equal(rebound.cashUsdCents, '110000');
  assert.equal(rebound.risk.currentStage, 0);
  assert.equal(rebound.risk.pnlKrwE4, '0');
  assert.equal(rebound.risk.stage, 20);
  assert.deepEqual(rebound.orders, []);
  const resume = run(2, '100000', '0', {
    accountId: 'paper',
    strategyVersion: plan.strategy.version,
    date: dates[2],
    stage: 20,
    userApproved: true,
    causeReviewed: true,
    validityReviewed: true,
    revalidated: false,
  });
  assert.equal(resume.orders[0].plannedUsdCents, '17600');
  const stopped = runTradingForwardDay(directory, plan, {
    ...day(3, [90]),
    valuation: {
      krwPerUsdHundredths: '60000',
      cashTransferUsdCents: '0',
      marksUsd: { [listingId]: '90' },
    },
  });
  assert.equal(stopped.risk.stage, 30);
  assert.deepEqual(stopped.orders, []);
  const saved = readTradingForward(directory);
  assert.equal(saved.journal.entries.length, 4);
  assert.equal(saved.journal.entries[1].flows[0].amountKrwE4, '1000000000');
  assert.deepEqual(saved.observedDates, dates.slice(0, 4));
});

test('binds run to synthetic account, immutable version and ordered trading dates', (t) => {
  const directory = start(t);
  const changed = { ...plan, strategy: strategies[3] };
  assert.throws(() => createTradingForward(directory, plan));
  assert.throws(() => runTradingForwardDay(directory, plan, day(1)), /date/);
  for (const scope of [
    changed,
    { ...plan, accountId: 'other' },
    { ...plan, source: 'live' },
    { ...plan, dates: dates.slice(0, 1) },
  ]) {
    assert.throws(() => runTradingForwardDay(directory, scope, day(0, [100])), /scope/);
  }
  for (const invalid of [
    { ...plan, source: 'live' },
    { ...plan, strategy: { ...plan.strategy, feeBps: 0 } },
    { ...plan, dates: [dates[0], dates[0]] },
  ]) {
    assert.throws(() => start(t, invalid), RangeError);
  }
  const resumed = start(t, changed);
  assert.deepEqual(readTradingForward(resumed).observedDates, []);
  assert.deepEqual(readTradingForward(directory).days, []);
  const early = day(0, [100]);
  early.observedAt = `${dates[0]}T13:44:59.999Z`;
  assert.throws(() => runTradingForwardDay(directory, plan, early), /early/);
  const missed = runTradingForwardDay(directory, plan, {
    ...day(0, [100]),
    observedAt: `${dates[1]}T13:46:00Z`,
  });
  assert.equal(missed.status, 'missed');
  assert.throws(() => runTradingForwardDay(directory, plan, day(1, [101])), /chronology/);
});

test('missing account valuation blocks progression until reconciled without retroactive fills', (t) => {
  const directory = start(t);
  const run = (input) => runTradingForwardDay(directory, plan, input);
  const first = run(day(0, [100]));
  const missing = day(1, [100, 90]);
  missing.valuation.marksUsd = {};
  const pending = run(missing);
  assert.equal(pending.status, 'account_missing');
  assert.equal(readTradingForward(directory).journal.pendingDate, dates[1]);
  assert.throws(() => run(day(2)), /date/);
  assert.throws(() => run(day(1, [100, 90])), /reconciliation/);
  const fixed = run({ ...day(1, [100, 90]), frame: null, observedAt: `${dates[2]}T13:00:00Z` });
  assert.deepEqual(fixed.positions, first.positions);
  assert.deepEqual(fixed.orders, []);
  assert.equal(fixed.status, 'reconciled');
  assert.equal(readTradingForward(directory).journal.pendingDate, null);
  const flat = run(day(2, [100, 90, 85]));
  assert.deepEqual(flat.positions, []);
  const saved = readTradingForward(directory);
  assert.deepEqual(saved.observedDates, [dates[0], dates[2]]);
  assert.equal(saved.days.length, 3);
  assert.equal(saved.journal.entries.length, 3);
  assert.equal(saved.completedTrades.length, 1);
});

test('unsafe permissions, lost writes, damaged records and missing storage cannot restart a run as new', (t) => {
  const directory = start(t);
  const path = join(directory, 'synthetic-forward.sqlite');
  const input = day(0, [100]);
  chmodSync(path, 0o644);
  assert.throws(() => runTradingForwardDay(directory, plan, input));
  chmodSync(path, 0o600);
  chmodSync(directory, 0o500);
  try {
    assert.throws(() => runTradingForwardDay(directory, plan, input));
  } finally {
    chmodSync(directory, 0o700);
  }
  assert.deepEqual(readTradingForward(directory).days, []);
  runTradingForwardDay(directory, plan, input);
  const bytes = readFileSync(path);
  const offset = bytes.indexOf('83992');
  assert.notEqual(offset, -1);
  bytes[offset] = 0x39;
  writeFileSync(path, bytes);
  assert.throws(() => readTradingForward(directory), /integrity/);
  assert.throws(() => runTradingForwardDay(directory, plan, day(1)), /integrity/);
  unlinkSync(path);
  assert.throws(() => runTradingForwardDay(directory, plan, day(1)));
  assert.throws(() => readTradingForward(directory));
});

test('simultaneous processes commit one fill and send no requests', async (t) => {
  const directory = start(t);
  const input = JSON.stringify([directory, plan, day(0, [100])]);
  const pair = pairContenders(t);
  const attempts = Array.from({ length: 2 }, () => {
    const child = spawn(process.execPath, ['tests/trading-forward-child.mjs'], {
      stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
      timeout: 15000,
    });
    pair(child);
    const done = new Promise((resolve, reject) => {
      let error = '';
      child.stderr.on('data', (chunk) => {
        error += chunk;
      });
      child.on('error', reject);
      child.stdin.on('error', reject);
      child.on('close', (code) => (error ? reject(new Error(error)) : resolve(code)));
      child.stdin.end(input);
    });
    return { child, done };
  });
  assert.deepEqual((await waitForContenders(attempts)).sort(), [0, 1]);
  const saved = readTradingForward(directory);
  assert.equal(saved.days.length, 1);
  assert.equal(saved.days[0].orders.length, 1);
  assert.equal(saved.days[0].orders[0].status, 'filled');
  assert.equal(saved.days[0].cashUsdCents, '83992');
  assert.equal(saved.journal.entries.length, 1);
});

test('lost settlement write retains the stop and consumes the interrupted session', (t) => {
  const directory = start(t);
  const input = day(0, [100]);
  input.valuation.krwPerUsdHundredths = '80000';
  const exec = DatabaseSync.prototype.exec;
  let commits = 0;
  const fault = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'COMMIT' && ++commits === 2) throw new Error('lost write');
    return exec.call(this, sql);
  });
  assert.throws(() => runTradingForwardDay(directory, plan, input), /lost write/);
  fault.mock.restore();
  const saved = readTradingForward(directory);
  assert.equal(saved.days[0].status, 'interrupted');
  assert.deepEqual(saved.observedDates, []);
  assert.throws(() => runTradingForwardDay(directory, plan, input), /date/);
  const later = runTradingForwardDay(directory, plan, day(1, [100, 101]));
  assert.equal(later.risk.stage, 20);
  assert.deepEqual(later.orders, []);
});

test('unconfirmed held listing, stale quotes and mismatched observations cannot certify coverage', (t) => {
  const directory = start(t);
  const run = (input) => runTradingForwardDay(directory, plan, input);
  const stale = day(0, [100]);
  stale.frame.listings[0].execution.quote.sourceTime = '2025-09-22T13:44:29Z';
  assert.equal(run(stale).status, 'missing_data');
  const buy = run(day(1, [101]));
  assert.equal(buy.status, 'traded');
  const missingHolding = day(2, [100]);
  missingHolding.frame.listings = [];
  assert.equal(run(missingHolding).status, 'missing_data');
  const mismatch = day(3, [95]);
  mismatch.valuation.marksUsd[listingId] = '105';
  assert.equal(run(mismatch).status, 'account_missing');
  const saved = readTradingForward(directory);
  assert.deepEqual(saved.observedDates, [dates[1]]);
  assert.equal(saved.days.at(-1).positions[0].enteredAt, buy.observedAt);
  assert.deepEqual(saved.completedTrades, []);
});

test('a risk reset preserves the measured breach for performance review', (t) => {
  const directory = start(t);
  const input = day(0);
  input.valuation.krwPerUsdHundredths = '80000';
  input.review = {
    accountId: 'paper',
    strategyVersion: plan.strategy.version,
    date: dates[0],
    stage: 20,
    userApproved: true,
    causeReviewed: true,
    validityReviewed: true,
    revalidated: true,
    reset: {
      basisKrwE4: '8000000000',
      drawdownPercent: [10, 20, 30],
      lossKrwE4: ['1000000000', '2000000000', '3000000000'],
    },
  };
  runTradingForwardDay(directory, plan, input);
  const saved = readTradingForward(directory);
  assert.equal(saved.days[0].risk.stage, 0);
  assert.equal(saved.days[0].risk.measuredStage, 20);
  assert.equal(saved.days[0].risk.reviewResult, 'reset');
  assert.equal(saved.days[0].risk.lossKrwE4, '2000000000');
});

test('invalid or missing simulated fills leave the day available for one corrected attempt', (t) => {
  const directory = start(t);
  const input = day(0, [100]);
  const before = readTradingForward(directory);
  for (const fillBps of [
    { [listingId]: 10001 },
    {},
    { [listingId]: -1 },
    { [listingId]: 0.5 },
    null,
  ]) {
    assert.throws(
      () => runTradingForwardDay(directory, plan, { ...input, fillBps }),
      /Invalid fill/,
    );
    assert.deepEqual(readTradingForward(directory), before);
  }
  assert.equal(runTradingForwardDay(directory, plan, input).orders[0].status, 'filled');
  assert.throws(() => runTradingForwardDay(directory, plan, input), /date/);
});

test('a failed contender waits for its blocked peer to close before fixture cleanup', {
  timeout: 5000,
}, async () => {
  const child = spawn(process.execPath, ['tests/trading-forward-child.mjs'], {
    stdio: ['pipe', 'ignore', 'ignore', 'pipe'],
    timeout: 2500,
  });
  let closed = false;
  const done = new Promise((resolve) =>
    child.once('close', () => {
      closed = true;
      resolve();
    }),
  );
  const failed = spawn(process.execPath, ['tests/trading-forward-child.mjs'], {
    stdio: 'ignore',
    timeout: 2500,
  });
  const failure = new Promise((_, reject) =>
    failed.once('close', () => reject(new Error('contender failed'))),
  );
  try {
    await assert.rejects(
      waitForContenders([
        { child: failed, done: failure },
        { child, done },
      ]),
      /contender failed/,
    );
    assert.equal(closed, true);
  } finally {
    if (!closed) child.kill();
    await done;
  }
});

test('a held ETF that becomes ineligible keeps its position and uses marks only for valuation', (t) => {
  for (const marked of [true, false]) {
    const directory = start(t);
    const bought = runTradingForwardDay(directory, plan, day(0, [100]));
    const next = day(1, [100, 90]);
    const listing = next.frame.listings[0];
    listing.eligibility = { eligible: false, reason: 'INELIGIBLE_ETF' };
    listing.bars = [];
    listing.execution = null;
    if (!marked) next.valuation.marksUsd = {};
    const result = runTradingForwardDay(directory, plan, next);
    assert.equal(result.status, marked ? 'missing_data' : 'account_missing');
    assert.ok(result.reasons.includes('HOLDING_UNCONFIRMED'));
    assert.equal(result.decisions[0].signal, 'excluded');
    assert.deepEqual(result.positions, bought.positions);
    assert.deepEqual(result.orders, []);
    assert.equal(result.cashUsdCents, '83992');
    const saved = readTradingForward(directory);
    assert.deepEqual(saved.observedDates, [dates[0]]);
    assert.equal(saved.journal.pendingDate, marked ? null : dates[1]);
    if (marked) assert.equal(saved.journal.entries.at(-1).equityKrwE4, '9837700000');
    assert.deepEqual(saved.days.at(-1), result);
  }
});
