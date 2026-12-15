import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { candleQuery } from '../scripts/toss-candles.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import { freezeTradingStrategies } from '../scripts/trading-strategy.ts';

export function submitMockOrder(port, order) {
  const runner = fileURLToPath(new URL('./toss-mock-order.mjs', import.meta.url));
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [runner, String(port), JSON.stringify(order)],
      { env: {}, timeout: 8000 },
      (error, stdout) => {
        if (error && error.code !== 1) return reject(error);
        try {
          resolve(JSON.parse(stdout));
        } catch (cause) {
          reject(cause);
        }
      },
    );
  });
}

const defaultDate = '2025-09-30';
const accountId = 'synthetic-account';

function history(stocks, date) {
  const retrievedAt = `${date}T12:00:00Z`;
  const calendar = [];
  const dates = [];
  for (let i = 0; dates.length < 120; i++) {
    const day = new Date(Date.parse(retrievedAt) - i * 86400000);
    const date = day.toISOString().slice(0, 10);
    const open = day.getUTCDay() % 6 !== 0;
    if (i && open) dates.push(date);
    const regularMarket = open
      ? { startTime: `${date}T13:30:00Z`, endTime: `${date}T20:00:00Z` }
      : null;
    calendar.push({
      source: { provider: 'tossinvest', endpoint: '/api/v1/market-calendar/US', date },
      status: 'success',
      retrievedAt,
      omissions: [],
      data: [{ today: { date, regularMarket } }],
    });
  }
  const markets = ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'].map((market) => ({
    source: { provider: 'tossinvest', endpoint: '/api/v1/stocks/all', market, status: 'ACTIVE' },
    retrievedAt,
    status: 'success',
    omissions: [],
    data: stocks
      .filter((stock) => stock.market === market)
      .map(({ symbol, isinCode }) => ({
        symbol,
        name: symbol,
        isinCode: isinCode ?? '',
        securityType: 'STOCK',
        isCommonShare: true,
      })),
  }));
  const candlePages = [dates.slice(0, 100), dates.slice(100)].map((page) => {
    const through = page[0];
    const source = { provider: 'tossinvest', endpoint: '/api/v1/candles' };
    const data = stocks.map(({ symbol, market, price }) => ({
      symbol,
      status: 'success',
      retrievedAt,
      omissions: [],
      page: { nextBefore: null },
      source: {
        ...source,
        market,
        ...candleQuery(symbol, ['1d', 'count=100', 'adjusted=true', `date=${through}`]).source,
      },
      data: page.map((text) => {
        const closePrice = text === dates[0] ? price : '100';
        return {
          timestamp: `${text}T04:00:00Z`,
          openPrice: closePrice,
          highPrice: closePrice,
          lowPrice: closePrice,
          closePrice,
          volume: '20000',
          currency: 'USD',
        };
      }),
    }));
    return { through, batch: { source, retrievedAt, data, error: null } };
  });
  return {
    date,
    sampleUse: 'untouched',
    listing: { date, basis: 'point_in_time', markets },
    calendar,
    candlePages,
  };
}

export function executionFixture(
  port,
  now = `${defaultDate}T13:45:00Z`,
  date = defaultDate,
  flat = false,
  markets = {},
) {
  const stocks = [
    { symbol: 'A', market: markets.A ?? 'NYSE', isinCode: null, price: '105' },
    {
      symbol: 'E',
      market: markets.E ?? 'NYSE',
      isinCode: 'US1234567890',
      price: markets.heldPrice ?? '90',
    },
  ];
  const listingId = `${stocks[1].market}:E:US1234567890`;
  const strategy = freezeTradingStrategies({
    from: '2025-01-01',
    through: '2025-12-31',
    decisionDates: ['2025-12-31'],
    evaluation: 'return_improvement',
    research: [],
  })[2];
  const scope = { accountId, strategyVersion: strategy.version, initialKrw: 1000000n };
  if (flat) for (const stock of stocks) stock.price = '100';
  const day = history(stocks, date);
  function market(asOf) {
    const prices = stocks.map((item) => ({
      ...item,
      source: 'synthetic',
      sourceTime: asOf,
      availableAt: asOf,
      session: 'regular',
      currency: 'USD',
    }));
    return {
      prices,
      quotes: prices.map((item) => ({ ...item, bid: item.price, ask: item.price })),
      conditions: stocks.map((item) => ({
        ...item,
        source: 'synthetic',
        availableAt: asOf,
        buy: true,
        sell: true,
        orderableUntil: `${date}T19:00:00Z`,
      })),
    };
  }
  Object.assign(day, market(now));
  const plan = {
    scanCompletedAt: `${date}T12:30:00Z`,
    scope,
    strategy,
    day,
    asOf: now,
    evidence: { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' },
  };
  const sessions = new Set();
  const attempts = [];
  const receipts = [];
  const owner = {
    now: () => now,
    claimSession(key) {
      if (sessions.has(key)) return false;
      sessions.add(key);
      return true;
    },
    refresh() {
      const asOf = owner.now();
      const observed = (data) => ({ accountId, asOf, status: 'success', data });
      const snapshot = {
        source: 'synthetic',
        cash: observed({ KRW: '0', USD: '900' }),
        exchange: observed('1000'),
        usdPower: observed([{ currency: 'USD', cashBuyingPower: '900' }]),
        krwPower: observed([{ currency: 'KRW', cashBuyingPower: '0' }]),
        stocks: observed(structuredClone(stocks)),
        holdings: observed([
          {
            items: [
              {
                symbol: 'E',
                currency: 'USD',
                quantity: '1.111111',
                marketCountry: 'US',
                marketValue: { amount: '100' },
              },
            ],
          },
        ]),
        lots: observed([
          { listingId, lotId: 'L', origin: 'automatic', quantity: '1.111111', disposed: '0' },
        ]),
        approvals: observed([]),
        conditions: observed([]),
        orders: observed(structuredClone(receipts)),
      };
      const account = {
        cashKrw: 0n,
        cashUsdCents: 90000n,
        availableUsdCents: 90000n,
        krwPerUsdHundredths: 100000n,
        holdings: [{ listingId, currency: 'USD', value: 10000n }],
        reservations: [],
        triggeredConditions: [],
      };
      const riskDay = { accountId, date, account, flows: [] };
      const risk = { day: riskDay, journal: simulateTradingRisk(scope, [riskDay]).journal };
      return {
        snapshot,
        risk,
        asOf,
        strategyVersion: strategy.version,
        session: { ...structuredClone(day.calendar[0]), retrievedAt: asOf },
        ...market(asOf),
        requiredRequests: 1,
        otherRequests: 0,
        control: 'open',
        fractional: true,
        maxBuyUsd: '1000',
        maxSellQuantity: '10',
      };
    },
    recordAttempt(attempt) {
      attempts.push(attempt);
      return true;
    },
    authorize: () => true,
    async submit(order) {
      const receipt = await submitMockOrder(port, order);
      now = new Date(Date.parse(now) + 1000).toISOString();
      if (receipt.status === 'accepted')
        receipts.push({
          ...order,
          orderId: receipt.orderId,
          currency: 'USD',
          status: 'PENDING',
          quantity: order.quantity ?? '0',
          execution: { filledQuantity: '0' },
          buyHold: { fee: '0.08', deductedFromAvailable: false },
        });
      return receipt;
    },
  };
  return { plan, owner, attempts };
}

export function applyLoss(scope, check, stage, approved) {
  const date = defaultDate;
  const account = {
    cashKrw: 0n,
    cashUsdCents: BigInt((100 - stage) * 1000),
    availableUsdCents: 0n,
    krwPerUsdHundredths: 100000n,
    holdings: [],
    reservations: [],
    triggeredConditions: [],
  };
  const sale = {
    accountId,
    strategyVersion: scope.strategyVersion,
    date,
    preapproved: approved,
    riskReducing: true,
    unaffected: true,
    orders: true,
    fills: true,
    holdings: true,
    price: true,
  };
  const day = { accountId, date, account: { ...account, cashUsdCents: 100000n }, flows: [] };
  check.risk = {
    day,
    journal: simulateTradingRisk(
      scope,
      [{ accountId, date: '2025-09-29', account, flows: [] }, day],
      undefined,
      sale,
    ).journal,
  };
  check.reduction = { listingId: 'NYSE:E:US1234567890', quantity: '1.111111', ...sale };
}
