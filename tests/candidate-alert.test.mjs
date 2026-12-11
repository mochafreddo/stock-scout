import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRequests, fixture as tossFixture } from './toss-cli-helper.mjs';

const alert = new URL('../scripts/candidate-alert.ts', import.meta.url);
const friday = '2026-11-27T21:00:00+09:00';

function run(t, at, answer, fixture = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'candidate-alert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, 'market.mjs');
  const log = join(dir, 'argv.jsonl');
  writeFileSync(log, '');
  writeFileSync(
    cli,
    `
    import { appendFileSync } from 'node:fs';
    import { dailyCandleItem } from ${JSON.stringify(new URL('./toss-cli-helper.mjs', import.meta.url).href)};
    const args = process.argv.slice(2);
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
    const answer = (${answer.toString()})(args, ${JSON.stringify(fixture)});
    const { status = 'success', exitCode, ...body } = answer;
    console.log(JSON.stringify({ version: 1, status, data: [], omissions: [], source: {provider: 'tossinvest'}, retrievedAt: '2026-11-27T18:15:00Z', ...body }));
    process.exitCode = exitCode ?? {success:0, error:1, partial:2}[status];
  `,
  );
  const result = spawnSync(process.execPath, [alert.pathname, '--at', at], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, STOCK_SCOUT_MARKET_CLI: cli },
  });
  assert.equal(result.signal, null);
  assert.ok(result.stdout.trim(), result.stderr);
  return {
    code: result.status,
    report: JSON.parse(result.stdout),
    calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),
  };
}

test('21:00 KST maps to the requested New York date and an explicit closed day stops the round', (t) => {
  const out = run(t, '2026-11-26T21:00:00+09:00', () => ({
    source: { provider: 'tossinvest', endpoint: '/api/v1/market-calendar/US', date: '2026-11-26' },
    data: [{ today: { date: '2026-11-26', regularMarket: null } }],
  }));
  assert.equal(out.code, 0);
  assert.equal(out.report.status, 'closed');
  assert.equal(out.report.tradeDate, '2026-11-26');
  assert.deepEqual(out.calls, [['sessions', '2026-11-26']]);
});

test('an unverified closed day defers the requested date before any market follow-up', (t) => {
  const out = run(t, friday, () => ({
    data: [{ today: { date: '2026-11-27', regularMarket: null } }],
  }));
  assert.deepEqual(
    [out.report.status, out.report.reason, out.report.date, out.code],
    ['deferred', 'CLI_RESULT_UNAVAILABLE', '2026-11-27', 2],
  );
  assert.deepEqual(out.calls, [['sessions', '2026-11-27']]);
});

test('mismatched session evidence cannot establish a holiday', (t) => {
  const date = '2026-11-27';
  const source = { provider: 'tossinvest', endpoint: '/api/v1/market-calendar/US', date };
  const row = { today: { date, regularMarket: null } };
  for (const fields of [
    { source: null },
    { source: { ...source, endpoint: '/api/v1/prices' } },
    { source: { ...source, date: '2026-11-26' } },
    { source: { ...source, symbol: null } },
    { data: [row, row] },
    { data: [{ today: { date: '2026-11-26', regularMarket: null }, nextBusinessDay: row.today }] },
  ]) {
    const out = run(
      t,
      friday,
      (_args, fixture) => ({ ...fixture, source: fixture.source ?? undefined }),
      { source, data: [row], ...fields },
    );
    assert.deepEqual(
      [out.report.status, out.report.reason, out.report.date, out.code],
      ['deferred', 'CLI_RESULT_UNAVAILABLE', date, 2],
    );
    assert.deepEqual(out.calls, [['sessions', date]]);
  }
});

test('a session CLI error retains its reason with provider-only evidence', (t) => {
  const out = run(t, friday, () => ({ status: 'error', error: { code: 'PERMISSION_DENIED' } }));
  assert.deepEqual(
    [out.report.status, out.report.reason, out.report.date, out.code],
    ['deferred', 'PERMISSION_DENIED', '2026-11-27', 2],
  );
  assert.deepEqual(out.calls, [['sessions', '2026-11-27']]);
});

test('the alert consumes a partial closed-day calendar from the real Toss CLI', (t) => {
  const f = tossFixture();
  t.after(f.close);
  const at = '2026-11-26T21:00:00+09:00';
  const date = '2026-11-26';
  const today = { date, dayMarket: null, preMarket: null, regularMarket: null, afterMarket: null };
  const result = spawnSync(process.execPath, [alert.pathname, '--at', at], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      TOSS_STATE_DIR: f.directory,
      NODE_OPTIONS: '--import=' + new URL('./toss-http-mock.mjs', import.meta.url).href,
      TEST_STEPS: JSON.stringify([
        { path: '/api/v1/market-calendar/US', body: { result: { today } } },
      ]),
      TEST_TRACE: f.trace,
      TEST_CLI_TRACE: f.cliTrace,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'closed');
  assert.deepEqual(readRequests(f.cliTrace), [
    ['--at', at],
    ['sessions', date],
  ]);
  assert.deepEqual(
    readRequests(f.trace).map(({ method, path, query }) => [method, path, query]),
    [
      ['POST', '/oauth2/token', ''],
      ['GET', '/api/v1/market-calendar/US', '?date=' + date],
    ],
  );
});

function marketAnswer([command, target, ...options], fixture) {
  function day(date) {
    const regularMarket =
      date === (fixture.closedFriday ? '2026-11-27' : '2026-11-26') || date === fixture.extraHoliday
        ? null
        : {
            startTime: date + 'T09:30:00-05:00',
            endTime: date + (date === '2026-11-27' ? 'T13:00:00' : 'T16:00:00') + '-05:00',
          };
    return date === fixture.unknownDate ? { date } : { date, regularMarket };
  }
  if (command === 'sessions') {
    const source = { provider: 'tossinvest', endpoint: '/api/v1/market-calendar/US', date: target };
    if (target === fixture.wrongSourceDate) source.date = '2026-11-01';
    return {
      source,
      status: 'partial',
      omissions: [
        {
          field: target === fixture.unknownDate ? 'today.regularMarket' : 'today.preMarket',
          reason: 'session_unknown',
        },
      ],
      data: [{ today: day(target) }],
    };
  }
  if (
    command === 'rankings' &&
    target === 'MARKET_TRADING_AMOUNT' &&
    options.join(' ') === '1d 20'
  ) {
    if (fixture.rankingError) return { status: 'error', error: { code: fixture.rankingError } };
    const symbols = fixture.symbols ?? [];
    return {
      data: symbols.map((symbol, i) => ({ symbol, rank: fixture.ranks?.[i] ?? i + 1 })),
      source: fixture.rankingSource ?? {
        provider: 'tossinvest',
        endpoint: '/api/v1/rankings',
        type: 'MARKET_TRADING_AMOUNT',
        duration: '1d',
        count: '20',
        marketCountry: 'US',
        aggregation: 'US_market',
        rankedAt: fixture.rankedAt,
        ...fixture.rankingOverrides,
      },
      status: symbols.length ? 'partial' : 'success',
      omissions: symbols.length ? [{ reason: 'fewer_than_requested' }] : [],
    };
  }
  if (command === 'stock') {
    if (target === 'AMB') return { status: 'error', error: { code: 'IDENTITY_AMBIGUOUS' } };
    return {
      source: { provider: 'tossinvest', endpoint: '/api/v1/stocks' },
      data: [
        {
          symbol: target,
          name: target + ' Inc',
          market: target === 'KOR' ? 'KOSPI' : 'NYSE',
          status: fixture.listingStatus?.[target] ?? 'ACTIVE',
          isinCode: null,
          securityType: target === 'ETF' ? 'ETF' : target === 'ADR' ? 'FOREIGN_STOCK' : 'STOCK',
        },
      ],
      ...fixture.stockResults?.[target],
    };
  }
  if (command === 'candles-batch') {
    const source = { provider: 'tossinvest', endpoint: '/api/v1/candles', freshness: 'unknown' };
    const through = options.find((arg) => arg.startsWith('date=')).slice(5);
    const data = target.split(',').map((symbol) => {
      const retrievedAt =
        fixture.retrievedBySymbol?.[symbol] ?? fixture.retrievedAt ?? '2026-11-27T18:00:00Z';
      if (symbol === 'FAILED')
        return dailyCandleItem(symbol, through, retrievedAt, {
          status: 'error',
          error: { code: 'TIMEOUT' },
        });
      if (symbol === 'BUDGET')
        return dailyCandleItem(symbol, through, retrievedAt, {
          status: 'not_queried',
          reason: 'REQUEST_LIMIT',
        });
      const rows = [];
      for (const [week, friday] of [6, 13, 20, 27].entries()) {
        for (let d = friday; d > friday - 5; d--) {
          const date = '2026-11-' + String(d).padStart(2, '0');
          if ((fixture.closedFriday ? d === 27 : d === 26) || (symbol === 'GAP' && d === 11))
            continue;
          const tiny = [
            '1.00000000000000001',
            '1.00000000000000002',
            '1.00000000000000003',
            '1.00000000000000004',
          ];
          const price =
            symbol === 'FLAT' ? '10' : symbol === 'DOWN' ? String(9 - week) : tiny[week];
          const row = {
            timestamp: date + 'T00:00:00-05:00',
            closePrice: price,
            openPrice: price,
            lowPrice: price,
            highPrice: price,
            volume: '0',
            currency: 'USD',
            completion: 'unknown',
            inProgress: 'unknown',
          };
          rows.push(row);
          if (symbol === 'CONFLICT' && d === 11) rows.push({ ...row, highPrice: '99' }, row);
          if (symbol === 'MIXED' && d === 11) row.currency = 'CAD';
          if (symbol === 'HOLIDAY' && d === 27)
            rows.push(
              { ...row, timestamp: '2026-11-26T00:00:00-05:00' },
              { ...row, timestamp: '2026-11-21T00:00:00-05:00' },
            );
          if (symbol === 'DUP' && d === 11) rows.push({ ...row, volume: '0.000' });
        }
      }
      const data = rows
        .filter((row) => row.timestamp.slice(0, 10) <= through)
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      return dailyCandleItem(symbol, through, retrievedAt, {
        status: 'partial',
        data,
        omissions: [{ reason: 'next_page' }],
        page: { nextBefore: '2026-11-01T00:00:00-04:00' },
        ...fixture.candleRows?.[symbol],
        source: fixture.candleSources?.[symbol],
      });
    });
    for (const symbol of fixture.duplicateResults ?? []) {
      const item = data.find((item) => item.symbol === symbol.toUpperCase());
      data.push({ ...item, symbol, source: { ...item.source, symbol } });
    }
    return { data, source, status: 'partial' };
  }
  throw new Error('unexpected market request');
}

for (const [label, fields] of [
  [
    'a partial weekly volume ranking',
    { symbols: ['UP'], rankingOverrides: { type: 'MARKET_TRADING_VOLUME', duration: '1w' } },
  ],
  ['an empty ranking with no query metadata', { rankingSource: { provider: 'tossinvest' } }],
  ['an empty ranking for a different count', { rankingOverrides: { count: '10' } }],
]) {
  test(`${label} defers the report before any stock or candle query`, (t) => {
    const out = run(t, friday, marketAnswer, fields);
    assert.deepEqual(
      [out.report.status, out.report.reason, out.code],
      ['deferred', 'CLI_RESULT_UNAVAILABLE', 2],
    );
    assert.deepEqual(
      out.calls.filter(([cmd]) => ['stock', 'candles-batch'].includes(cmd)),
      [],
    );
  });
}

test('a ranking CLI error retains its reason when query metadata is unavailable', (t) => {
  const out = run(t, friday, marketAnswer, { rankingError: 'PERMISSION_DENIED' });
  assert.deepEqual(
    [out.report.status, out.report.reason, out.code],
    ['deferred', 'PERMISSION_DENIED', 2],
  );
});

test('Friday before its early close uses the preceding three weeks and preserves an empty ranking', (t) => {
  const out = run(t, friday, marketAnswer);
  assert.equal(out.code, 0);
  assert.equal(out.report.status, 'evaluated');
  assert.deepEqual(out.report.candidates, []);
  assert.deepEqual(
    out.report.weeks.map((week) => week.at(-1)),
    ['2026-11-06', '2026-11-13', '2026-11-20'],
  );
  assert.equal(out.report.nextRegularClose, '2026-11-27T13:00:00-05:00');
  assert.deepEqual(
    out.calls.filter(([cmd]) => cmd === 'rankings'),
    [['rankings', 'MARKET_TRADING_AMOUNT', '1d', '20']],
  );
});

test('candidate evaluation is deferred when the ranking is timestamped after retrieval', (t) => {
  const out = run(t, friday, marketAnswer, { symbols: ['UP'], rankedAt: '2026-11-27T18:15:01Z' });
  assert.equal(out.report.status, 'deferred');
  assert.equal(out.report.reason, 'RANKING_TIME_UNCONFIRMED');
  assert.deepEqual(out.report.candidates, []);
});

test('original rank and decimal closes choose three, while conflicting, missing and unqueried rows stay visible', (t) => {
  const symbols = [
    'ETF',
    'UP',
    'ADR',
    'DUP',
    'FOURTH',
    'FLAT',
    'DOWN',
    'GAP',
    'CONFLICT',
    'BUDGET',
    'AMB',
    'KOR',
  ];
  const out = run(t, friday, marketAnswer, { symbols, rankedAt: '2026-11-27T10:59:00Z' });
  assert.equal(out.code, 2);
  assert.equal(out.report.status, 'evaluated');
  assert.equal(out.report.rankedAt, '2026-11-27T10:59:00Z');
  assert.equal(out.report.evaluatedCount, 6);
  assert.deepEqual(
    out.report.candidates.map(({ symbol, rank }) => [symbol, rank]),
    [
      ['UP', 2],
      ['ADR', 3],
      ['DUP', 4],
    ],
  );
  assert.equal(Object.hasOwn(out.report, 'source'), false);
  assert.ok(
    out.report.candidates.every((candidate) => !Object.hasOwn(candidate, 'tradingAmountUSD')),
  );
  assert.deepEqual(out.report.candidates[0].closes, [
    '1.00000000000000001',
    '1.00000000000000002',
    '1.00000000000000003',
  ]);
  assert.deepEqual(out.report.held.map(({ symbol, reason }) => [symbol, reason]).sort(), [
    ['AMB', 'IDENTITY_AMBIGUOUS'],
    ['BUDGET', 'REQUEST_LIMIT'],
    ['CONFLICT', 'CONFLICTING_BAR'],
    ['GAP', 'MISSING_BAR'],
  ]);
  assert.deepEqual(out.report.held.find((h) => h.symbol === 'GAP').missingDates, ['2026-11-11']);
  assert.deepEqual(out.report.rankingOmissions, [{ reason: 'fewer_than_requested' }]);
  const batches = out.calls.filter(([cmd]) => cmd === 'candles-batch');
  assert.equal(batches.length, 1);
  assert.equal(batches[0][1], 'UP,ADR,DUP,FOURTH,FLAT,DOWN,GAP,CONFLICT,BUDGET');
  assert.ok(batches[0].includes('adjusted=true'));
  assert.ok(batches[0].includes('date=2026-11-20'));
});

test('candidate alerts hold a stock result from a different endpoint without requesting its bars', (t) => {
  const out = run(t, friday, marketAnswer, {
    symbols: ['UP', 'WRONG'],
    stockResults: {
      WRONG: { source: { provider: 'tossinvest', endpoint: '/api/v1/prices' } },
    },
  });
  assert.equal(out.code, 2);
  assert.deepEqual(out.report.held, [{ rank: 2, symbol: 'WRONG', reason: 'IDENTITY_UNCONFIRMED' }]);
  assert.deepEqual(
    out.report.candidates.map(({ symbol }) => symbol),
    ['UP'],
  );
  assert.deepEqual(
    out.calls.filter(([command]) => command === 'candles-batch').map(([, target]) => target),
    ['UP'],
  );
});

test('candidate alerts distinguish mismatched stock identity from an unusable CLI envelope', (t) => {
  const listing = {
    name: 'Listed Inc',
    market: 'NYSE',
    status: 'ACTIVE',
    securityType: 'STOCK',
    isinCode: 'US0000000001',
  };
  const stockSource = { provider: 'tossinvest', endpoint: '/api/v1/stocks' };
  const out = run(t, friday, marketAnswer, {
    symbols: ['UP', 'LISTED', 'SYMBOL', 'MARKET', 'ISIN', 'BADISIN', 'ROWS', 'ENVELOPE'],
    stockResults: {
      LISTED: {
        data: [{ ...listing, symbol: 'LISTED' }],
        source: { ...stockSource, symbol: 'LISTED', market: 'NYSE', isinCode: 'US0000000001' },
      },
      SYMBOL: { data: [{ ...listing, symbol: 'OTHER' }] },
      MARKET: { source: { ...stockSource, market: 'NASDAQ' } },
      ISIN: { source: { ...stockSource, isinCode: 'US0000000002' } },
      BADISIN: { data: [{ ...listing, symbol: 'BADISIN', isinCode: 'invalid' }] },
      ROWS: {
        data: [
          { ...listing, symbol: 'ROWS' },
          { ...listing, symbol: 'ROWS' },
        ],
      },
      ENVELOPE: { source: { ...stockSource, provider: 'other' } },
    },
  });
  assert.equal(out.code, 2);
  assert.deepEqual(
    out.report.held.map(({ symbol, reason }) => [symbol, reason]),
    [
      ['SYMBOL', 'IDENTITY_UNCONFIRMED'],
      ['MARKET', 'IDENTITY_UNCONFIRMED'],
      ['ISIN', 'IDENTITY_UNCONFIRMED'],
      ['BADISIN', 'IDENTITY_UNCONFIRMED'],
      ['ROWS', 'IDENTITY_UNCONFIRMED'],
      ['ENVELOPE', 'CLI_RESULT_UNAVAILABLE'],
    ],
  );
  assert.deepEqual(
    out.report.candidates.map(({ symbol }) => symbol),
    ['UP', 'LISTED'],
  );
  assert.deepEqual(
    out.calls.filter(([command]) => command === 'candles-batch').map(([, target]) => target),
    ['UP,LISTED'],
  );
});

test('only the selected listing and matching candle request can supply weekly evidence', (t) => {
  const out = run(t, friday, marketAnswer, {
    symbols: [
      'UP',
      'DATE',
      'MARKET',
      'ISIN',
      'BEFORE',
      'COUNT',
      'PROVIDER',
      'DUPROW',
      'CASEDUP',
      'PAGE',
      'OMISSION',
      'INDEX',
      'BUDGET',
      'FAILED',
    ],
    duplicateResults: ['DUPROW', 'casedup'],
    candleSources: {
      DATE: { date: '2026-11-13' },
      MARKET: { market: 'NASDAQ' },
      ISIN: { isinCode: 'US0000000001' },
      BEFORE: { before: '2026-11-20T00:00:00Z' },
      COUNT: { count: 20 },
      PROVIDER: { provider: 'other' },
    },
    candleRows: {
      PAGE: { page: { nextBefore: null } },
      OMISSION: { page: { nextBefore: null }, omissions: [{}] },
      INDEX: { page: { nextBefore: null }, omissions: [{ reason: 'invalid_item', index: 100 }] },
    },
  });
  assert.equal(out.code, 2);
  assert.deepEqual(
    out.report.candidates.map(({ symbol }) => symbol),
    ['UP'],
  );
  assert.deepEqual(
    out.report.held.map(({ symbol, reason }) => [symbol, reason]),
    [
      ['DATE', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['MARKET', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['ISIN', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['BEFORE', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['COUNT', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['PROVIDER', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['DUPROW', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['CASEDUP', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['PAGE', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['OMISSION', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['INDEX', 'CANDLE_SOURCE_UNCONFIRMED'],
      ['BUDGET', 'REQUEST_LIMIT'],
      ['FAILED', 'TIMEOUT'],
    ],
  );
});

test('at the shortened Friday close the current week qualifies only for bars retrieved at or after close', (t) => {
  const at = '2026-11-27T18:00:00Z';
  const before = run(t, at, marketAnswer, {
    symbols: ['UP'],
    retrievedAt: '2026-11-27T12:59:59.999999-05:00',
  });
  assert.deepEqual(before.report.weeks[2], [
    '2026-11-23',
    '2026-11-24',
    '2026-11-25',
    '2026-11-27',
  ]);
  assert.equal(before.report.held[0].reason, 'UNCLOSED_AT_RETRIEVAL');
  assert.deepEqual(before.report.held[0].unclosedDates, ['2026-11-27']);
  const observed = { date: '2026-11-27', completion: 'unknown', inProgress: 'unknown' };
  assert.deepEqual(
    before.report.candleCoverage[0].providerFinality.find((row) => row.date === observed.date),
    observed,
  );
  assert.deepEqual(before.report.candidates, []);
  const closed = run(t, at, marketAnswer, { symbols: ['UP'], retrievedAt: at });
  assert.deepEqual(
    closed.report.candleCoverage[0].providerFinality.find((row) => row.date === observed.date),
    observed,
  );
  assert.deepEqual(
    closed.report.candidates.map((c) => c.symbol),
    ['UP'],
  );
  assert.equal(closed.report.rankedAt, null);
});

test('page state, per-listing retrieval and rejected calendar dates are independent of weekly coverage', (t) => {
  const at = '2026-11-27T18:00:00Z';
  const out = run(t, at, marketAnswer, {
    symbols: ['EARLY', 'UNKNOWN', 'EMPTY', 'HOLIDAY', 'MIXED'],
    retrievedBySymbol: { EARLY: '2026-11-27T17:59:59.999999Z' },
    extraHoliday: '2026-11-09',

    candleRows: {
      UNKNOWN: { page: {}, omissions: [{ reason: 'pagination_unknown' }] },
      EMPTY: {
        status: 'success',
        data: [],
        page: { nextBefore: null },
        omissions: [],
      },
    },
  });
  assert.equal(out.code, 2);
  assert.deepEqual(
    out.report.candidates.map(({ symbol }) => symbol),
    ['UNKNOWN', 'HOLIDAY'],
  );
  assert.deepEqual(
    out.report.held.map(({ symbol, reason }) => [symbol, reason]),
    [
      ['EARLY', 'UNCLOSED_AT_RETRIEVAL'],
      ['EMPTY', 'MISSING_BAR'],
      ['MIXED', 'CURRENCY_CONFLICT'],
    ],
  );
  assert.deepEqual(
    out.report.candleCoverage.map(({ symbol, olderPages, secured }) => [
      symbol,
      olderPages,
      secured,
    ]),
    [
      ['EARLY', 'yes', 12],
      ['UNKNOWN', 'unknown', 13],
      ['EMPTY', 'no', 0],
      ['HOLIDAY', 'yes', 13],
      ['MIXED', 'yes', 13],
    ],
  );
  const holiday = out.report.candleCoverage.find(({ symbol }) => symbol === 'HOLIDAY');
  assert.deepEqual(
    holiday.omissions.filter(({ date }) => date),
    [
      { date: '2026-11-26', reason: 'MARKET_CLOSED' },
      { date: '2026-11-21', reason: 'REGULAR_CLOSE_UNCONFIRMED' },
      { date: '2026-11-09', reason: 'MARKET_CLOSED' },
    ],
  );
});

test('an explicit Friday holiday completes the week at Thursday close and uses the observed Thursday bar', (t) => {
  const out = run(t, '2026-11-26T21:00:00Z', marketAnswer, { closedFriday: true, symbols: ['UP'] });
  assert.equal(out.report.status, 'evaluated');
  assert.deepEqual(out.report.weeks[2], ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26']);
  assert.equal(
    out.calls.filter(([cmd, date]) => cmd === 'sessions' && date === '2026-11-27').length,
    1,
  );
  assert.deepEqual(
    out.report.candidates.map((c) => c.symbol),
    ['UP'],
  );
});

test('a mismatched calendar for a past or remaining weekday stops evaluation at that date', (t) => {
  for (const [at, date, closedFriday] of [
    [friday, '2026-11-11', false],
    ['2026-11-26T21:00:00Z', '2026-11-27', true],
  ]) {
    const out = run(t, at, marketAnswer, { wrongSourceDate: date, closedFriday });
    assert.deepEqual(
      [out.report.status, out.report.reason, out.report.date, out.code],
      ['deferred', 'SCHEDULE_UNKNOWN', date, 2],
    );
    assert.equal(out.calls.at(-1)[1], date);
    assert.ok(out.calls.every(([cmd]) => cmd === 'sessions'));
  }
});

test('missing target or intervening session defers the round without substituting an older week', (t) => {
  for (const date of ['2026-11-27', '2026-11-11']) {
    const out = run(t, friday, marketAnswer, { unknownDate: date });
    assert.equal(out.code, 2);
    assert.equal(out.report.status, 'deferred');
    assert.equal(out.report.date, date);
    assert.equal(out.report.reason, 'SCHEDULE_UNKNOWN');
    assert.ok(out.calls.every(([cmd]) => cmd === 'sessions'));
  }
});

test('failed or contradictory CLI responses cannot produce a normal round', (t) => {
  for (const answer of [
    () => {
      throw new Error('fixture unavailable');
    },
    () => ({ exitCode: 2, data: [{ today: { date: '2026-11-27', regularMarket: null } }] }),
    () => ({
      error: { code: 'PERMISSION_DENIED' },
      data: [{ today: { date: '2026-11-27', regularMarket: null } }],
    }),
  ]) {
    const result = run(t, friday, answer);
    assert.equal(result.code, 2);
    assert.equal(result.report.status, 'deferred');
    assert.equal(result.report.reason, 'CLI_RESULT_UNAVAILABLE');
  }
});

test('equal and falling closes are evaluated without producing a candidate', (t) => {
  const out = run(t, friday, marketAnswer, { symbols: ['FLAT', 'DOWN'] });
  assert.equal(out.report.evaluatedCount, 2);
  assert.deepEqual(out.report.candidates, []);
  assert.deepEqual(out.report.held, []);
});

test('active US listings are selected by numeric rank, preserving input order for ties', (t) => {
  const out = run(t, friday, marketAnswer, {
    symbols: ['LATER', 'UNKNOWN', 'UP', 'ADR', 'DEAD', 'NEW', 'DUP', 'BOTH', 'both', 'EXTRA'],
    ranks: [9, 8, 1, 1, 3, 4, 6, 10, 11, 21],
    listingStatus: { UNKNOWN: 'NEW_STATUS', DEAD: 'DELISTED', NEW: 'SCHEDULED' },
  });
  assert.deepEqual(
    out.report.candidates.map((c) => c.symbol),
    ['UP', 'ADR', 'DUP'],
  );
  assert.deepEqual(
    out.report.held.map((h) => [h.symbol, h.reason]),
    [
      ['UNKNOWN', 'LISTING_STATUS_UNKNOWN'],
      ['BOTH', 'DUPLICATE_SYMBOL'],
      ['both', 'DUPLICATE_SYMBOL'],
    ],
  );
  assert.deepEqual(
    out.calls.filter(([c]) => c === 'candles-batch').map(([, symbols]) => symbols),
    ['UP,ADR,DUP,LATER'],
  );
  assert.ok(!out.calls.some(([cmd, symbol]) => cmd === 'stock' && symbol === 'EXTRA'));
});
