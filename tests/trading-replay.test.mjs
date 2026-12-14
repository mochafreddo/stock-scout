import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candleQuery } from '../scripts/toss-candles.ts';
import { replayTradingHistory } from '../scripts/trading-replay.ts';

const date = '2025-11-28';
const cutoff = '2025-11-28T14:45:00Z';
const evidence = { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' };
const request = { through: date, cutoffs: [{ date, asOf: cutoff }], evidence };

test('checks access, processing and retention before the evidence loader can read anything', () => {
  let reads = 0;
  const load = () => {
    reads++;
    return { days: [], disclosures: [] };
  };
  const cases = [
    [{ ...evidence, access: 'denied' }, 0, 'access', 'denied'],
    [{ ...evidence, processing: undefined }, 0, 'processing', 'unconfirmed'],
    [evidence, 1, 'retention', 'unconfirmed'],
    [{ ...evidence, maxRetentionDays: 0 }, 1, 'retention', 'duration_exceeded'],
  ];
  for (const [permission, retentionDays, requirement, reason] of cases) {
    assert.deepEqual(
      replayTradingHistory({ ...request, evidence: permission, retentionDays }, load),
      {
        status: 'held',
        blockers: [{ requirement, reason }],
      },
    );
  }
  assert.equal(reads, 0);
});

test('selects only the filing revision available at each cutoff, including fractional boundaries', () => {
  const days = [
    { date: '2025-11-26', asOf: '2025-11-26T14:45:00Z' },
    { date, asOf: '2025-11-28T14:45:00.000001Z' },
  ];
  const filings = [
    { filingId: 'SYN-1', revisionId: 'original', availableAt: '2025-11-26T14:45:00Z' },
    { filingId: 'SYN-1', revisionId: 'amendment', availableAt: '2025-11-28T09:45:00.000001-05:00' },
    { filingId: 'SYN-1', revisionId: 'future', availableAt: '2025-11-28T14:45:00.000002Z' },
    { filingId: 'SYN-2', revisionId: 'future', availableAt: '2025-11-28T14:45:01Z' },
  ].map((filing) => ({ ...filing, source: 'synthetic filings' }));
  const result = replayTradingHistory({ ...request, cutoffs: days }, () => ({
    days: [],
    disclosures: filings.toReversed(),
  }));
  assert.deepEqual(
    result.frames.map((frame) => frame.disclosures),
    [[filings[0]], [filings[1]]],
  );
});

const identity = { symbol: 'SYN', market: 'NYSE', isinCode: null };

function historicalDay(tradingDate = date) {
  const retrievedAt = `${tradingDate}T13:00:00Z`;
  const markets = ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'].map((market) => ({
    status: 'success',
    source: { provider: 'tossinvest', endpoint: '/api/v1/stocks/all', market, status: 'ACTIVE' },
    retrievedAt,
    omissions: [],
    data:
      market === identity.market
        ? [
            {
              symbol: identity.symbol,
              name: 'Synthetic',
              isinCode: '',
              securityType: 'STOCK',
              isCommonShare: true,
            },
          ]
        : [],
  }));
  const calendar = [];
  const closedDays = [];
  for (let i = 0; i < 180; i++) {
    const day = new Date(Date.parse(tradingDate) - i * 86400000);
    const dayText = day.toISOString().slice(0, 10);
    const isOpen = day.getUTCDay() % 6 !== 0 && dayText !== '2025-11-27';
    if (isOpen && i > 0) closedDays.push(dayText);
    calendar.push({
      status: 'success',
      source: { provider: 'tossinvest', endpoint: '/api/v1/market-calendar/US', date: dayText },
      retrievedAt,
      omissions: [],
      data: [
        {
          today: {
            date: dayText,
            regularMarket: isOpen
              ? {
                  startTime: `${dayText}T14:30:00Z`,
                  endTime: `${dayText}T18:00:00Z`,
                }
              : null,
          },
        },
      ],
    });
  }
  const candlePages = [closedDays.slice(0, 100), closedDays.slice(100, 120)].map((dates) => {
    const through = dates[0];
    const source = {
      provider: 'tossinvest',
      endpoint: '/api/v1/candles',
      market: identity.market,
      ...candleQuery(identity.symbol, ['1d', 'count=100', 'adjusted=true', `date=${through}`])
        .source,
    };
    const data = dates.map((day) => ({
      timestamp: `${day}T${day > '2025-11-02' ? '05' : '04'}:00:00Z`,
      openPrice: '100',
      highPrice: '103',
      lowPrice: '98',
      closePrice: '102',
      volume: '1200',
      currency: 'USD',
    }));
    return {
      through,
      batch: {
        source,
        retrievedAt,
        error: null,
        data: [
          {
            symbol: identity.symbol,
            status: 'success',
            source,
            retrievedAt,
            data,
            page: { nextBefore: null },
            omissions: [],
          },
        ],
      },
    };
  });
  return {
    date: tradingDate,
    sampleUse: 'untouched',
    listing: { date: tradingDate, basis: 'point_in_time', markets },
    calendar,
    candlePages,
  };
}

function replayDay(day) {
  return replayTradingHistory(request, () => ({ days: [day], disclosures: [] })).frames[0];
}

test('only replays an evidenced historical universe and exposes earlier completed bars to strategies', () => {
  const day = historicalDay();
  const frame = replayDay(day);
  assert.equal(frame.universe, 'point_in_time');
  assert.equal(frame.listings[0].eligibility.eligible, true);
  const { bars } = frame.listings[0];
  assert.equal(bars.length, 120);
  assert.equal(bars.at(-1).date, '2025-11-26');
  assert.equal(bars.at(-1).closePrice, '102');
  for (const listing of [
    undefined,
    { ...day.listing, basis: 'current_only' },
    {
      ...day.listing,
      markets: day.listing.markets.map((market) => ({
        ...market,
        retrievedAt: '2025-11-29T13:00:00Z',
      })),
    },
  ]) {
    const partial = replayDay({ ...day, listing });
    assert.equal(partial.universe, 'unconfirmed');
    assert.deepEqual(partial.listings, []);
    assert.ok(partial.reasons.includes('POINT_IN_TIME_UNIVERSE_UNCONFIRMED'));
  }
});

function executableDay() {
  const observation = {
    ...identity,
    source: 'synthetic tape',
    sourceTime: '2025-11-28T14:44:59Z',
    availableAt: cutoff,
    session: 'regular',
    currency: 'USD',
  };
  return {
    ...historicalDay(),
    prices: [{ ...observation, price: '102' }],
    quotes: [{ ...observation, bid: '101.9', ask: '102.1' }],
    conditions: [
      {
        ...identity,
        source: 'synthetic order rules',
        availableAt: cutoff,
        buy: true,
        sell: true,
        orderableUntil: '2025-11-28T17:00:00Z',
      },
    ],
  };
}

test('requires independently timed price, quote, session and trade conditions at the order cutoff', () => {
  const day = executableDay();
  const frame = replayDay(day);
  assert.equal(frame.listings[0].execution.price.price, '102');
  assert.equal(frame.listings[0].execution.quote.ask, '102.1');
  assert.equal(frame.listings[0].execution.session.endTime, '2025-11-28T18:00:00Z');
  const cases = [
    [{ prices: [{ ...day.prices[0], sourceTime: undefined }] }, 'PRICE_PROVENANCE_UNCONFIRMED'],
    [{ quotes: [{ ...day.quotes[0], sourceTime: undefined }] }, 'QUOTE_PROVENANCE_UNCONFIRMED'],
    [{ quotes: [{ ...day.quotes[0], session: undefined }] }, 'QUOTE_PROVENANCE_UNCONFIRMED'],
    [
      { quotes: [{ ...day.quotes[0], availableAt: '2025-11-28T14:45:00.000001Z' }] },
      'QUOTE_PROVENANCE_UNCONFIRMED',
    ],
    [{ quotes: [{ ...day.quotes[0], isinCode: 'US1234567890' }] }, 'QUOTE_PROVENANCE_UNCONFIRMED'],
    [{ calendar: day.calendar.slice(1) }, 'SESSION_PROVENANCE_UNCONFIRMED'],
    [
      { conditions: [{ ...day.conditions[0], orderableUntil: cutoff }] },
      'TRADE_CONDITIONS_UNCONFIRMED',
    ],
  ];
  for (const [change, reason] of cases) {
    const partial = replayDay({ ...day, ...change });
    assert.equal(partial.listings[0].execution, null, reason);
    assert.ok(partial.reasons.includes(reason), reason);
  }
  for (const asOf of ['2025-11-28T14:44:59.999999Z', '2025-11-28T14:50:00Z']) {
    const result = replayTradingHistory({ ...request, cutoffs: [{ date, asOf }] }, () => ({
      days: [day],
      disclosures: [],
    }));
    assert.ok(result.frames[0].reasons.includes('ORDER_WINDOW_UNCONFIRMED'));
  }
});

test('reports measured dates and survivorship gaps for both horizons without promoting exploratory data', () => {
  const dates = ['2022-11-01', '2025-11-25', '2025-11-26', '2025-11-27', date];
  const cutoffs = dates.map((date) => ({ date, asOf: `${date}T14:45:00Z` }));
  const day = executableDay();
  const exploratory = {
    ...day,
    date: '2025-11-26',
    listing: { ...day.listing, basis: 'current_only' },
    calendar: day.calendar.map((session) => ({ ...session, retrievedAt: '2025-11-26T13:00:00Z' })),
  };
  const result = replayTradingHistory({ ...request, cutoffs }, () => ({
    days: [day, exploratory],
    disclosures: [],
  }));
  assert.equal(result.coverage.scope, 'requested_cutoffs');
  assert.deepEqual(result.coverage.fiveYears, {
    after: '2020-11-28',
    through: date,
    observed: { from: '2025-11-26', through: date, dates: ['2025-11-26', date] },
    independentDates: [date],
    exploratoryDates: ['2025-11-26'],
    missingDates: ['2022-11-01', '2025-11-25', '2025-11-27'],
    unconfirmedUniverseDates: dates.slice(0, -1),
  });
  assert.deepEqual(result.coverage.recentThreeYears.missingDates, ['2025-11-25', '2025-11-27']);
  const used = replayDay({ ...day, sampleUse: 'exploration' });
  assert.equal(used.coverage, 'exploratory');
  assert.ok(used.reasons.includes('SAMPLE_NOT_INDEPENDENT'));
  const openOnly = replayDay({
    ...day,
    quotes: [],
    dailyOpens: [
      {
        ...identity,
        source: 'synthetic daily bar',
        availableAt: cutoff,
        price: '100',
        currency: 'USD',
      },
    ],
  });
  assert.equal(openOnly.coverage, 'exploratory');
  assert.equal(openOnly.listings[0].execution, null);
  assert.equal(openOnly.listings[0].dailyOpen.price, '100');
  assert.ok(openOnly.reasons.includes('DAILY_OPEN_ONLY'));
});

test('keeps known market and candle evidence when a later revision is present in the archive', () => {
  const day = executableDay();
  const later = '2025-11-28T14:45:00.000001Z';
  const correctedSession = {
    ...day.calendar[0],
    retrievedAt: later,
    data: [
      {
        today: {
          date,
          regularMarket: {
            startTime: '2025-11-28T14:30:00Z',
            endTime: '2025-11-28T17:30:00Z',
          },
        },
      },
    ],
  };
  const sourcePages = day.candlePages;
  const revisedPage = {
    ...sourcePages[0],
    batch: {
      ...sourcePages[0].batch,
      retrievedAt: later,
      data: sourcePages[0].batch.data.map((item) => ({
        ...item,
        retrievedAt: later,
        data: [{ ...item.data[0], closePrice: '103' }, ...item.data.slice(1)],
      })),
    },
  };
  const archive = {
    ...day,
    calendar: [correctedSession, ...day.calendar],
    candlePages: [...sourcePages, revisedPage],
    quotes: [{ ...day.quotes[0], ask: '104', availableAt: later }, ...day.quotes],
  };
  const frame = replayDay(archive);
  assert.equal(frame.coverage, 'independent');
  assert.equal(frame.listings[0].execution.quote.ask, '102.1');
  assert.equal(frame.listings[0].execution.session.endTime, '2025-11-28T18:00:00Z');
  assert.equal(frame.listings[0].bars.at(-1).closePrice, '102');
  const revised = replayTradingHistory({ ...request, cutoffs: [{ date, asOf: later }] }, () => ({
    days: [archive],
    disclosures: [],
  })).frames[0];
  assert.equal(revised.listings[0].execution.quote.ask, '104');
  assert.equal(revised.listings[0].execution.session.endTime, '2025-11-28T17:30:00Z');
  assert.equal(revised.listings[0].bars.at(-1).closePrice, '103');
});

test('audits omitted sessions separately from holidays and days with no calendar proof', () => {
  const day = executableDay();
  const result = replayTradingHistory(request, () => ({
    days: [day],
    disclosures: [],
    coverageCalendar: day.calendar.slice(0, 3),
  }));
  const audit = result.coverage.calendarAudit.recentThreeYears;
  assert.deepEqual(audit.missingCutoffDates, ['2025-11-26']);
  assert.deepEqual(audit.unconfirmedCalendarRanges, [
    { from: '2022-11-29', through: '2025-11-25' },
  ]);
  assert.deepEqual(audit.unconfirmedUniverseDates, ['2025-11-26']);
  assert.deepEqual(audit.observedRanges, [{ from: date, through: date }]);
  assert.deepEqual(result.coverage.fiveYears.missingDates, []);
  assert.equal(result.frames.length, 1);
});

test('calendar evidence cannot fill a market data gap or reconstruct historical order evidence', () => {
  const day = executableDay();
  const earlier = '2025-11-26';
  const cutoffs = [{ date: earlier, asOf: `${earlier}T14:45:00Z` }, ...request.cutoffs];
  const data = {
    coverageCalendar: day.calendar.slice(0, 4),
    days: [
      {
        ...day,
        date: earlier,
        listing: { ...day.listing, basis: 'current_only' },
        calendar: [{ ...day.calendar[2], retrievedAt: `${earlier}T13:00:00Z` }],
      },
      { ...day, quotes: [] },
    ],
    disclosures: [],
  };
  const result = replayTradingHistory({ ...request, cutoffs }, () => data);
  const audit = result.coverage.calendarAudit.fiveYears;
  assert.deepEqual(audit.missingCutoffDates, ['2025-11-25']);
  assert.deepEqual(audit.missingMarketDataDates, ['2025-11-25', earlier]);
  assert.deepEqual(audit.observedRanges, [{ from: date, through: date }]);
  assert.deepEqual(audit.unconfirmedUniverseDates, ['2025-11-25', earlier]);
  assert.deepEqual(audit.executionEvidenceDates, []);
  assert.deepEqual(result.coverage.fiveYears.independentDates, []);
});

test('ignores later calendar corrections, flags ties and keeps the three and five year boundaries', () => {
  const day = executableDay();
  const today = day.calendar[0];
  const holiday = day.calendar[1];
  const coverageCalendar = [
    today,
    { ...today, retrievedAt: '2025-11-29T12:00:00Z' },
    holiday,
    holiday,
    day.calendar[2],
  ];
  const result = replayTradingHistory(request, () => ({ days: [day], coverageCalendar }));
  const { fiveYears, recentThreeYears } = result.coverage.calendarAudit;
  assert.deepEqual(fiveYears.executionEvidenceDates, [date]);
  assert.deepEqual(fiveYears.unconfirmedCalendarRanges, [
    { from: '2020-11-29', through: '2025-11-25' },
    { from: '2025-11-27', through: '2025-11-27' },
  ]);
  assert.equal(recentThreeYears.unconfirmedCalendarRanges[0].from, '2022-11-29');
  assert.deepEqual(recentThreeYears.executionEvidenceDates, [date]);
  assert.equal(replayTradingHistory(request, () => ({ days: [day] })).coverage.calendarAudit, null);
});

test('prior bars alone never establish a price on the replay date', () => {
  const day = executableDay();
  const audit = replayTradingHistory(request, () => ({
    days: [{ ...day, prices: [], quotes: [], dailyOpens: [] }],
    coverageCalendar: [day.calendar[0]],
  })).coverage.calendarAudit.fiveYears;
  assert.deepEqual(audit.observedRanges, []);
  assert.deepEqual(audit.missingMarketDataDates, [date]);
});

test('only a same-day opening price available at or after the open counts as observed', () => {
  const day = historicalDay();
  for (const [availableAt, observed] of [
    ['2025-11-26T14:30:00Z', false],
    ['2025-11-28T14:29:59.999999Z', false],
    ['2025-11-28T14:30:00Z', true],
  ]) {
    const open = { ...identity, source: 'synthetic', price: '100', currency: 'USD', availableAt };
    const result = replayTradingHistory(request, () => ({
      days: [{ ...day, dailyOpens: [open] }],
      coverageCalendar: [day.calendar[0]],
    }));
    const audit = result.coverage.calendarAudit.fiveYears;
    assert.deepEqual(audit.missingMarketDataDates, observed ? [] : [date], availableAt);
    assert.equal(result.frames[0].listings[0].dailyOpen?.price, observed ? '100' : undefined);
    assert.deepEqual(audit.executionEvidenceDates, []);
  }
});

test('confirmed holidays bridge observed sessions but unknown dates break the range', () => {
  const earlier = '2025-11-26';
  const first = historicalDay(earlier);
  const last = executableDay();
  const availableAt = '2025-11-26T14:30:00Z';
  const open = { ...identity, source: 'synthetic', price: '100', currency: 'USD', availableAt };
  const cutoffs = [{ date: earlier, asOf: availableAt }, ...request.cutoffs];
  function audit(coverageCalendar) {
    return replayTradingHistory({ ...request, cutoffs }, () => ({
      days: [{ ...first, dailyOpens: [open] }, last],
      coverageCalendar,
    })).coverage.calendarAudit.recentThreeYears;
  }
  const [friday, holiday, wednesday] = last.calendar;
  assert.deepEqual(audit([friday, holiday, wednesday]).observedRanges, [
    { from: earlier, through: date },
  ]);
  assert.deepEqual(audit([friday, wednesday]).observedRanges, [
    { from: earlier, through: earlier },
    { from: date, through: date },
  ]);
  assert.deepEqual(audit([]).unconfirmedCalendarRanges, [{ from: '2022-11-29', through: date }]);
});
