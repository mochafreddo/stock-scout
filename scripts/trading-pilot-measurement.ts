import { spawnSync } from 'node:child_process';
import { candleQuery, matchesCandleQuery } from './toss-candles.ts';
import { matchesSessionQuery, parseSessionInterval, usDate, validDate } from './toss-sessions.ts';
import { usMarkets } from './toss-stock.ts';
import { laterThan, positiveDecimal, record, validTime } from './toss-values.ts';
import { assessTradingDataUse } from './trading-data-access.ts';
import { inspectTradingBars } from './trading-gaps.ts';
import { runTradingPilotDay, selectTradingPilot } from './trading-pilot.ts';
import { insideOrderWindow, orderWindowSeconds } from './trading-replay.ts';
import { isStockType } from './trading-universe.ts';

type Response = Parameters<typeof selectTradingPilot>[0][number] & {
  retrievedAt: string;
  page?: unknown;
};
type Input = {
  evidence: Parameters<typeof assessTradingDataUse>[0];
  read: (args: string[], timeoutMs: number) => { result: Response; requests: number };
  now: () => number;
  wait?: (ms: number) => void;
};
type Bar = { date: string; closePrice: string; volume: string };

export function measureTradingPilot({ evidence, read, now, wait }: Input) {
  if (assessTradingDataUse(evidence).status !== 'eligible')
    throw new RangeError('Missing data permission');
  const start = now();
  let status = 'query_failed';
  let stage = 'calendar';
  let deadline = start + 1200000;
  function remaining() {
    const current = now();
    if (current < start || current >= deadline) {
      status = current >= deadline && deadline < start + 1200000 ? 'outside_window' : 'timeout';
      throw new Error('Time limit');
    }
    return deadline - current;
  }
  let requests = 0;
  function outsideWindow() {
    return {
      status: 'outside_window',
      stage: 'window',
      requests,
      elapsedMs: now() - start,
      scenarios: [],
    };
  }
  function query(...args: string[]) {
    const ms = remaining();
    if (requests + 10 > 700) {
      status = 'request_limit';
      throw new Error('Request limit');
    }
    const response = read(args, ms);
    if (!Number.isInteger(response.requests) || response.requests < 1 || response.requests > 10)
      throw new Error('Invalid request count');
    requests += response.requests;
    remaining();
    const { result } = response;
    if (
      result.source.provider !== 'tossinvest' ||
      !['success', 'partial'].includes(result.status) ||
      !validTime(result.retrievedAt) ||
      Date.parse(result.retrievedAt) > now()
    )
      throw new Error('Invalid CLI result');
    return result;
  }
  try {
    const date = usDate.format(new Date(start));
    const days: string[] = [];
    let current = date;
    let session: { startTime: string; endTime: string } | null = null;
    let target = 0;
    while (days.length < 120) {
      const { source, data, status } = query('sessions', current);
      const prior = data[0]?.previousBusinessDay;
      if (
        !matchesSessionQuery(source, data, status, current) ||
        !record(prior) ||
        !validDate(prior.date) ||
        prior.date >= current
      )
        throw new Error('Invalid calendar');
      if (!days.length) {
        const today = data[0].today;
        if (!record(today)) throw new Error('Missing schedule');
        if (today.regularMarket !== null) {
          const regular = parseSessionInterval(today.regularMarket, date, 'regularMarket');
          if (typeof regular === 'string') throw new Error('Invalid regular session');
          session = regular;
          const open = Date.parse(regular.startTime);
          target = open + orderWindowSeconds.start * 1000;
          if (wait)
            deadline = Math.min(
              deadline,
              open + orderWindowSeconds.end * 1000,
              Date.parse(regular.endTime),
            );
          if (Date.parse(regular.endTime) <= start) days.push(date);
        }
        if (wait && (!session || Math.max(target, now()) >= deadline)) return outsideWindow();
      }
      const interval = parseSessionInterval(prior.regularMarket, prior.date, 'regularMarket');
      if (typeof interval === 'string' || Date.parse(interval.endTime) >= start)
        throw new Error('Incomplete session');
      current = prior.date;
      days.push(current);
    }
    stage = 'markets';
    const markets = [...usMarkets].map((market) => query('tradable', market));
    if (markets.some((m) => !m.data.length)) throw new Error('Missing market');
    function history(symbol: string, dates: string[]) {
      const bars: Bar[] = [];
      const count = `count=${dates.length}`;
      const midnight = (date: string) =>
        candleQuery(symbol, ['1d', count, `date=${date}`]).query.get('before');
      let before = midnight(dates[0]);
      const oldest = midnight(dates[dates.length - 1]);
      if (!before || !oldest) throw new Error('Missing boundary');
      while (true) {
        const options = ['1d', count, 'adjusted=true', `before=${before}`];
        const result = query('candles', symbol, ...options);
        if (
          !matchesCandleQuery(result, candleQuery(symbol, options)) ||
          result.omissions.some((o) => o.reason !== 'next_page') ||
          !record(result.page)
        )
          throw new Error('Invalid candle page');
        for (const { timestamp, currency, closePrice, volume } of result.data) {
          if (
            !validTime(timestamp) ||
            currency !== 'USD' ||
            typeof closePrice !== 'string' ||
            typeof volume !== 'string' ||
            laterThan(timestamp, before)
          )
            throw new Error('Invalid daily observation');
          const day = usDate.format(new Date(timestamp));
          const boundary = midnight(day);
          if (!boundary || laterThan(timestamp, boundary) || laterThan(boundary, timestamp))
            throw new Error('Invalid session time');
          if (day >= dates[dates.length - 1]) bars.push({ date: day, closePrice, volume });
        }
        const next = result.page.nextBefore;
        if (next === null) break;
        if (!validTime(next) || !laterThan(before, next)) throw new Error('Repeated cursor');
        if (laterThan(oldest, next) || bars.some((b) => b.date === dates[dates.length - 1])) break;
        before = next;
      }
      if (inspectTradingBars(dates, { bars }).reason === 'invalid')
        throw new Error('Invalid daily history');
      return { bars };
    }
    stage = 'selection';
    const recent = days.slice(0, 20);
    const sample = selectTradingPilot(markets, recent, (m) => history(m.symbol, recent), evidence);
    const selected = { NYSE: 0, NASDAQ: 0, AMEX: 0 };
    stage = 'history';
    let rechecks = 0;
    const rows = sample.rows.map((member) => {
      const { symbol, market, isinCode } = member;
      const info = query('stock', symbol);
      const stock = info.data[0];
      if (
        info.status !== 'success' ||
        info.source.endpoint !== '/api/v1/stocks' ||
        info.data.length !== 1 ||
        stock.symbol !== symbol ||
        stock.market !== market ||
        stock.isinCode !== isinCode ||
        typeof stock.securityType !== 'string' ||
        !isStockType(stock.securityType)
      )
        throw new Error('Unconfirmed listing');
      if (market === 'NYSE' || market === 'NASDAQ' || market === 'AMEX') selected[market]++;
      const first = history(symbol, days);
      let retry: ReturnType<typeof history> | undefined;
      if (inspectTradingBars(days, first).missing.length) {
        rechecks++;
        retry = history(symbol, days);
      }
      return {
        ...member,
        securityType: stock.securityType,
        isCommonShare: true,
        identityConfirmed: true,
        tradable: stock.status === 'ACTIVE',
        listingStatus:
          stock.status === 'DELISTED'
            ? ('delisted' as const)
            : stock.status === 'SUSPENDED'
              ? ('suspended' as const)
              : undefined,
        first,
        retry,
      };
    });
    if (wait && session) {
      stage = 'window';
      const delay = target - now();
      if (delay > 0) wait(delay);
      if (!insideOrderWindow(new Date(now()).toISOString(), session)) return outsideWindow();
    }
    stage = 'prices';
    const prices = query('prices', rows.map((r) => r.symbol).join(','), 'staleAfterSeconds=30');
    const asOf = new Date(now()).toISOString();
    const bySymbol = new Map<
      string,
      { currency: string; price: string; sourceTime: string; availableAt: string; session?: string }
    >();
    const expected = new Set(rows.map((r) => r.symbol));
    if (prices.source.endpoint !== '/api/v1/prices') throw new Error('Wrong price source');
    for (const { symbol, lastPrice, currency, timestamp } of prices.data) {
      if (typeof symbol !== 'string' || !expected.delete(symbol))
        throw new Error('Invalid price identity');
      if (
        currency !== 'USD' ||
        !positiveDecimal(lastPrice) ||
        !validTime(timestamp) ||
        laterThan(timestamp, prices.retrievedAt)
      )
        continue;
      bySymbol.set(symbol, {
        currency,
        price: lastPrice,
        sourceTime: timestamp,
        availableAt: prices.retrievedAt,
        session: typeof prices.source.session === 'string' ? prices.source.session : undefined,
      });
    }
    const fresh = [...bySymbol.values()].filter((p) => !laterThan(asOf, p.sourceTime, 30)).length;
    const checks = rows.map((r) => inspectTradingBars(days, r.retry ?? r.first));
    const complete = checks.filter((c) => c.reason === 'complete').length;
    const bands = rows.reduce(
      (counts, row) => {
        counts[row.band]++;
        return counts;
      },
      { unknown: 0, low: 0, middle: 0, high: 0 },
    );
    const summary = {
      requests,
      selected,
      bands,
      complete,
      rechecks,
      recentGaps: checks.filter((c) => c.missing.some((day) => day >= days[19])).length,
      fresh,
      unconfirmed: 100 - bySymbol.size,
      stale: bySymbol.size - fresh,
      elapsedMs: now() - start,
      through: days[0],
      from: days[119],
    };
    remaining();
    if (!session || !insideOrderWindow(asOf, session))
      return { ...summary, status: 'outside_window', scenarios: [] };
    stage = 'simulation';
    const pilot = runTradingPilotDay({
      sample,
      dates: days,
      markets: [...usMarkets],
      evidence,
      asOf,
      session,
      rows: rows.map((r) => ({ ...r, price: bySymbol.get(r.symbol) })),
    });
    const scenarios = pilot.scenarios.map(
      ({ policy, rule, momentum, signals, held, allocations, paths }) => ({
        policy,
        rule,
        momentum,
        signals,
        held: held.length,
        allocations: allocations.length,
        fills: paths.base.fills.length,
        missedPathFills: paths.missed.fills.length,
        partialPathFills: paths.partial.fills.length,
        adversePathFills: paths.adverse.fills.length,
      }),
    );
    remaining();
    return { ...summary, status: 'simulated', limitations: pilot.limitations, scenarios };
  } catch {
    return { status, stage, requests, elapsedMs: now() - start, scenarios: [] };
  }
}

const runCli = `
import {channel} from 'node:diagnostics_channel';
import {readFileSync, writeSync} from 'node:fs';
let sent=0;
channel('http.client.request.start').subscribe(()=>sent++);
process.on('exit',()=>writeSync(3,String(sent)));
const entry=process.argv[1];
process.argv=[process.execPath,'scripts/toss.ts',...JSON.parse(readFileSync(0,'utf8'))];
await import(entry);
`;

export function measureTradingPilotWithCli(
  evidence: Input['evidence'],
  safeToQuery: () => boolean,
) {
  return measureTradingPilot({
    evidence,
    now: Date.now,
    wait(ms) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
    read(args, timeoutMs) {
      const start = performance.now();
      if (safeToQuery() !== true) throw new Error('Pilot unavailable');
      const timeout = Math.floor(timeoutMs - (performance.now() - start));
      if (timeout <= 0) throw new Error('Time limit');
      const child = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', runCli, new URL('./toss.ts', import.meta.url).href],
        {
          input: JSON.stringify(args),
          timeout,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
          maxBuffer: 16 * 1024 * 1024,
          env: {
            PATH: process.env.PATH,
            LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
            TOSS_STATE_DIR: process.env.TOSS_STATE_DIR,
          },
        },
      );
      if (child.error || child.status === null || !child.output[3])
        throw new Error('Pilot CLI interrupted');
      const result = JSON.parse(child.stdout.toString());
      return { result, requests: Number(child.output[3].toString()) };
    },
  });
}
