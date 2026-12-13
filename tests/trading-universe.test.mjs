import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectTradingUniverse } from '../scripts/trading-universe.ts';

const markets = ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'];
const empty = (market) => ({
  status: 'success',
  source: { provider: 'tossinvest', endpoint: '/api/v1/stocks/all', market, status: 'ACTIVE' },
  data: [],
  omissions: [],
});
const listing = {
  symbol: 'OUTSIDE',
  name: 'Outside',
  securityType: 'STOCK',
  isCommonShare: true,
  isinCode: '',
};

test('includes an eligible listing outside rankings and distinguishes missing markets from empty markets', () => {
  const results = markets.map(empty);
  results[0].data.push(listing);
  results[1] = { ...results[1], status: 'error' };
  const result = selectTradingUniverse(results);
  assert.equal(result.listings[0].reason, 'COMMON_SHARE');
  assert.equal(result.listings[0].symbol, 'OUTSIDE');
  assert.deepEqual(
    result.coverage.filter((row) => row.status !== 'complete'),
    [{ market: 'NASDAQ', status: 'unavailable', omissions: [] }],
  );
});

test('same symbol on multiple markets and duplicate listings are held for identity', () => {
  const results = markets.map(empty);
  results[0].data.push(listing, listing);
  results[1].data.push(listing);
  const result = selectTradingUniverse(results);
  assert.deepEqual(
    result.listings.map((row) => row.reason),
    ['IDENTITY_AMBIGUOUS', 'IDENTITY_AMBIGUOUS', 'IDENTITY_AMBIGUOUS'],
  );
});

test('partial market data and unconfirmed ETF type remain visible', () => {
  const results = markets.map(empty);
  results[0] = {
    ...results[0],
    status: 'partial',
    omissions: [{ reason: 'invalid_item', index: 1 }],
    data: [{ ...listing, symbol: 'FUND', securityType: 'ETF', isCommonShare: false }],
  };
  const result = selectTradingUniverse(results);
  assert.equal(result.coverage[0].status, 'partial');
  assert.equal(result.coverage[0].omissions[0].reason, 'invalid_item');
  assert.equal(result.listings[0].reason, 'ETF_ELIGIBILITY_UNCONFIRMED');
});

test('calendar covers every date, skips weekends and uses the actual early close', async () => {
  const { completedTradingDays } = await import('../scripts/trading-universe.ts');
  const asOf = '2025-11-28T19:00:00Z';
  const calendar = [];
  for (let i = 0; i < 200; i++) {
    const date = new Date(Date.UTC(2025, 10, 28 - i)).toISOString().slice(0, 10);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const regularMarket =
      weekday === 0 || weekday === 6 || date === '2025-11-27'
        ? null
        : {
            startTime: `${date}T14:30:00Z`,
            endTime: `${date}T${date === '2025-11-28' ? '18' : '21'}:00:00Z`,
          };
    calendar.push({
      status: 'success',
      retrievedAt: asOf,
      source: { provider: 'tossinvest', endpoint: '/api/v1/market-calendar/US', date },
      data: [{ today: { date, regularMarket } }],
      omissions: [],
    });
  }
  const result = completedTradingDays(calendar, asOf);
  assert.equal(result.reason, null);
  assert.equal(result.dates.length, 120);
  assert.equal(completedTradingDays(calendar, asOf, 130).dates.length, 130);
  assert.equal(result.dates.at(-1), '2025-11-28');
  assert.equal(result.dates.at(-2), '2025-11-26');
  assert.equal(
    completedTradingDays(
      calendar.filter((row) => row.source.date !== '2025-11-27'),
      asOf,
    ).reason,
    'CALENDAR_UNCONFIRMED',
  );
  const beforeClose = completedTradingDays(
    calendar.map((row) => ({ ...row, retrievedAt: '2025-11-28T17:59:00Z' })),
    '2025-11-28T17:59:00Z',
  );
  assert.equal(beforeClose.dates.at(-1), '2025-11-26');
  const { evaluateTradingListing } = await import('../scripts/trading-universe.ts');
  const { candleQuery } = await import('../scripts/toss-candles.ts');
  const candidate = {
    symbol: 'OUTSIDE',
    name: 'Outside',
    market: 'NYSE',
    isinCode: null,
    securityType: 'STOCK',
    reason: 'COMMON_SHARE',
    identityCoverageComplete: true,
    coverageTimes: Array(4).fill('2025-11-28T18:00:00Z'),
  };
  const page = (days) => {
    const through = days.at(-1);
    const request = candleQuery('OUTSIDE', ['1d', 'count=100', 'adjusted=true', `date=${through}`]);
    const source = {
      provider: 'tossinvest',
      endpoint: '/api/v1/candles',
      ...request.source,
      market: 'NYSE',
    };
    const data = days.toReversed().map((day) => ({
      timestamp: `${day}T${day > '2025-03-09' && day <= '2025-11-02' ? '04' : '05'}:00:00Z`,
      openPrice: '1',
      highPrice: '1',
      lowPrice: '1',
      closePrice: '1',
      volume: '1',
      currency: 'USD',
    }));
    return {
      through,
      batch: {
        source,
        retrievedAt: asOf,
        error: null,
        data: [
          {
            symbol: 'OUTSIDE',
            status: 'success',
            source,
            retrievedAt: asOf,
            data,
            page: { nextBefore: null },
            omissions: [],
          },
        ],
      },
    };
  };
  const days = result.dates;
  const pages = [page(days.slice(0, 100)), page(days.slice(100))];
  assert.equal(evaluateTradingListing(candidate, calendar, asOf, pages, []).eligible, true);
  const fund = {
    ...candidate,
    symbol: 'OUTSIDE',
    securityType: 'ETF',
    reason: 'ETF_ELIGIBILITY_UNCONFIRMED',
  };
  const classification = {
    symbol: 'OUTSIDE',
    market: 'NYSE',
    isinCode: null,
    source: 'synthetic',
    observedAt: '2025-11-27T12:00:00Z',
    validFrom: '2025-01-01',
    validThrough: '2025-12-31',
    category: 'theme_equity',
    leveraged: false,
    inverse: false,
  };
  assert.equal(
    evaluateTradingListing(fund, calendar, asOf, pages, [classification]).eligible,
    true,
  );
  assert.equal(
    evaluateTradingListing(fund, calendar, asOf, pages, [{ ...classification, inverse: true }])
      .reason,
    'INELIGIBLE_ETF',
  );
  assert.equal(
    evaluateTradingListing(candidate, calendar, asOf, [page(days.slice(0, 99)), pages[1]], [])
      .reason,
    'INSUFFICIENT_HISTORY',
  );
  assert.equal(
    evaluateTradingListing(
      candidate,
      calendar,
      asOf,
      [pages[0], page(days.slice(100).filter((_, i) => i !== 5))],
      [],
    ).reason,
    'RECENT_BAR_MISSING',
  );
});

test('ETF classification needs one dated listing-bound ordinary equity evidence record', async () => {
  const { classifyEtf } = await import('../scripts/trading-universe.ts');
  const fund = { symbol: 'FUND', market: 'NYSE', isinCode: 'US1234567890' };
  const evidence = {
    ...fund,
    source: 'synthetic-classification',
    observedAt: '2025-11-27T12:00:00Z',
    validFrom: '2025-01-01',
    validThrough: '2025-12-31',
    category: 'sector_equity',
    leveraged: false,
    inverse: false,
  };
  assert.equal(classifyEtf(fund, [evidence], '2025-11-28T19:00:00Z'), 'ELIGIBLE_ETF');
  assert.equal(classifyEtf(fund, [], '2025-11-28T19:00:00Z'), 'ETF_ELIGIBILITY_UNCONFIRMED');
  assert.equal(
    classifyEtf(fund, [evidence, evidence], '2025-11-28T19:00:00Z'),
    'ETF_ELIGIBILITY_UNCONFIRMED',
  );
  assert.equal(
    classifyEtf(fund, [{ ...evidence, leveraged: true }], '2025-11-28T19:00:00Z'),
    'INELIGIBLE_ETF',
  );
  assert.equal(
    classifyEtf(fund, [{ ...evidence, isinCode: 'US9999999999' }], '2025-11-28T19:00:00Z'),
    'ETF_ELIGIBILITY_UNCONFIRMED',
  );
  assert.equal(
    classifyEtf(
      fund,
      [{ ...evidence, observedAt: '2025-11-29T00:00:00Z' }],
      '2025-11-28T19:00:00Z',
    ),
    'ETF_ELIGIBILITY_UNCONFIRMED',
  );
});

test('combined decision holds an otherwise eligible listing when calendar coverage is missing', async () => {
  const { evaluateTradingListing } = await import('../scripts/trading-universe.ts');
  const candidate = {
    symbol: 'OUTSIDE',
    name: 'Outside',
    market: 'NYSE',
    isinCode: null,
    securityType: 'STOCK',
    reason: 'COMMON_SHARE',
    identityCoverageComplete: true,
    coverageTimes: Array(4).fill('2025-11-28T18:00:00Z'),
  };
  assert.equal(
    evaluateTradingListing(candidate, [], '2025-11-28T19:00:00Z', [], []).reason,
    'CALENDAR_UNCONFIRMED',
  );
  assert.equal(
    evaluateTradingListing(
      { ...candidate, reason: 'IDENTITY_AMBIGUOUS' },
      [],
      '2025-11-28T19:00:00Z',
      [],
      [],
    ).reason,
    'IDENTITY_AMBIGUOUS',
  );
});

test('a failed market cannot prove that a symbol identifies one listing', async () => {
  const { evaluateTradingListing } = await import('../scripts/trading-universe.ts');
  const results = markets.map(empty);
  results[0].data.push(listing);
  results[1].status = 'error';
  const selected = selectTradingUniverse(results).listings[0];
  assert.equal(
    evaluateTradingListing(selected, [], '2025-11-28T19:00:00Z', [], []).reason,
    'IDENTITY_UNCONFIRMED',
  );
});

test('a listing retrieved after the decision time cannot establish eligibility', async () => {
  const { evaluateTradingListing } = await import('../scripts/trading-universe.ts');
  const results = markets.map((market) => ({
    ...empty(market),
    retrievedAt: '2025-11-29T00:00:00Z',
  }));
  results[0].data.push(listing);
  const selected = selectTradingUniverse(results).listings[0];
  assert.equal(
    evaluateTradingListing(selected, [], '2025-11-28T19:00:00Z', [], []).reason,
    'LISTING_TIME_UNCONFIRMED',
  );
});
