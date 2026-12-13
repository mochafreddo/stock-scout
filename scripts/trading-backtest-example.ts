import { candleQuery } from './toss-candles.ts';
import { runTradingBacktest, type TradingBacktestInput } from './trading-backtest.ts';
import { replayTradingHistory, type TradingReplayEvidence } from './trading-replay.ts';
import { freezeTradingStrategies, type TradingStrategyPlan } from './trading-strategy.ts';

const dates = ['2025-09-15', '2025-09-16', '2025-09-17', '2025-09-18'];
const plan: TradingStrategyPlan = {
  from: dates[0],
  through: dates[3],
  decisionDates: [dates[3]],
  evaluation: 'return_improvement',
  research: [],
};
const [, , breakout] = freezeTradingStrategies(plan);
const etf = 'NYSE:INDEX';
const identities = [
  { symbol: 'A', market: 'NYSE', isinCode: 'US0123456789' },
  { symbol: 'INDEX', market: 'NYSE', isinCode: null },
];

function day(date: string, index: number): TradingReplayEvidence['days'][number] {
  const asOf = `${date}T13:45:00Z`;
  const retrievedAt = `${date}T13:10:00Z`;
  const closed: string[] = [];
  const calendar = [];
  for (let i = 0; closed.length < 120; i++) {
    const instant = new Date(Date.parse(date) - i * 86400000);
    const text = instant.toISOString().slice(0, 10);
    const open = instant.getUTCDay() % 6 !== 0;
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
  const markets = ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'].map((market) => ({
    source: { provider: 'tossinvest', endpoint: '/api/v1/stocks/all', market, status: 'ACTIVE' },
    retrievedAt,
    status: 'success',
    omissions: [],
    data: identities
      .filter((row) => row.market === market)
      .map(({ symbol, isinCode }) => ({
        symbol,
        name: `Synthetic ${symbol}`,
        isinCode: isinCode ?? '',
        securityType: symbol === 'A' ? 'STOCK' : 'ETF',
        isCommonShare: symbol === 'A',
      })),
  }));
  const prices = [10, 8, 12, 11];
  const candlePages = [closed.slice(0, 100), closed.slice(100)].map((page) => {
    const through = page[0];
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
      data: page.map((text) => {
        const close = symbol === 'A' ? String(prices[index - closed.indexOf(text)] ?? 9) : '20';
        return {
          timestamp: `${text}T04:00:00Z`,
          openPrice: close,
          highPrice: close,
          lowPrice: close,
          closePrice: close,
          volume: '200000',
          currency: 'USD',
        };
      }),
    }));
    return { through, batch: { source, retrievedAt, data, error: null } };
  });
  const observations = identities.map((row) => ({
    ...row,
    source: 'synthetic',
    availableAt: asOf,
    sourceTime: asOf,
    session: 'regular',
    currency: 'USD',
    price: row.symbol === 'A' ? String(prices[index]) : '20',
  }));
  return {
    date,
    sampleUse: 'untouched',
    listing: { date, basis: 'point_in_time', markets },
    calendar,
    candlePages,
    etfEvidence: [
      {
        ...identities[1],
        source: 'synthetic',
        observedAt: retrievedAt,
        validFrom: date,
        validThrough: date,
        category: 'ordinary_equity',
        leveraged: false,
        inverse: false,
      },
    ],
    prices: observations,
    quotes: observations.map((row) => ({ ...row, bid: row.price, ask: row.price })),
    conditions: observations.map((row) => ({
      ...row,
      buy: true,
      sell: true,
      orderableUntil: `${date}T19:00:00Z`,
    })),
  };
}

export function syntheticBacktestDays() {
  return dates.map(day);
}

export function syntheticBacktestInput(days = syntheticBacktestDays()): TradingBacktestInput {
  const evidence = { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' } as const;
  const replay = replayTradingHistory(
    {
      through: plan.through,
      evidence,
      cutoffs: dates.map((date) => ({ date, asOf: `${date}T13:45:00Z` })),
    },
    () => ({ days, disclosures: [] }),
  );
  if (replay.status === 'held') throw new Error('Synthetic replay unavailable');
  return {
    strategy: breakout,
    initialUsdCents: 100000n,
    benchmark: {
      ...identities[1],
      validFrom: plan.from,
      validThrough: plan.through,
      category: 'ordinary_equity',
      leveraged: false,
      inverse: false,
      listingId: etf,
      index: 'S&P 500',
      source: 'synthetic',
      availableAt: '2025-09-15T13:00:00Z',
    },
    costs: { taxBps: 0, transactionBps: 0, fxBps: 0 },
    days: replay.frames.map((frame) => ({
      frame,
      krwPerUsdHundredths: 130000n,
      availableAt: frame.asOf,
      priceBasis: 'raw',
      actions: [],
    })),
  };
}

if (import.meta.main) {
  const result = runTradingBacktest(syntheticBacktestInput());
  console.log(
    JSON.stringify(result, (_, value) => (typeof value === 'bigint' ? String(value) : value), 2),
  );
}
