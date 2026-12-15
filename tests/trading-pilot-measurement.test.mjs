import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { candleQuery } from '../scripts/toss-candles.ts';
import {
  measureTradingPilot,
  measureTradingPilotWithCli,
} from '../scripts/trading-pilot-measurement.ts';

const evidence = { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' };
const markets = ['NYSE', 'NASDAQ', 'AMEX', 'US_ETC'];
const dates = Array.from({ length: 121 }, (_, i) =>
  new Date(Date.UTC(2027, 2, 4 - i)).toISOString().slice(0, 10),
);
function fixture(asOf = '2027-03-04T14:45:00Z', firstDay = 1) {
  const calls = [];
  function read(args) {
    calls.push(args);
    const [cmd, key, ...rest] = args;
    const source = { provider: 'tossinvest' };
    const result = { source, retrievedAt: asOf, omissions: [], status: 'success', data: [] };
    if (cmd === 'sessions') {
      const session = (date) => ({
        date,
        regularMarket: { startTime: `${date}T14:30:00Z`, endTime: `${date}T21:00:00Z` },
      });
      Object.assign(source, { date: key, endpoint: '/api/v1/market-calendar/US' });
      result.data = [
        { today: session(key), previousBusinessDay: session(dates[dates.indexOf(key) + 1]) },
      ];
    } else if (cmd === 'tradable') {
      Object.assign(source, { market: key, status: 'ACTIVE', endpoint: '/api/v1/stocks/all' });
      result.data = Array.from({ length: 70 }, (_, i) => ({
        symbol: `TEST${markets.indexOf(key)}${i}`,
        name: 'Synthetic',
        securityType: 'STOCK',
        isCommonShare: true,
        isinCode: '',
      }));
    } else if (cmd === 'stock') {
      source.endpoint = '/api/v1/stocks';
      result.data = [
        {
          symbol: key,
          market: markets[Number(key[4])],
          isinCode: null,
          status: 'ACTIVE',
          securityType: 'STOCK',
        },
      ];
    } else if (cmd === 'candles') {
      const request = candleQuery(key, rest);
      Object.assign(source, request.source, { endpoint: '/api/v1/candles' });
      assert.equal(source.before, `${dates[firstDay]}T05:00:00.000Z`);
      result.page = { nextBefore: null };
      result.data = dates.slice(firstDay, source.count + firstDay).map((date, i) => ({
        timestamp: `${date}T05:00:00Z`,
        closePrice: i === 0 ? '11' : '10',
        volume: '200000',
        currency: 'USD',
      }));
    } else if (cmd === 'prices') {
      Object.assign(source, { endpoint: '/api/v1/prices', session: 'unknown' });
      result.data = key
        .split(',')
        .map((symbol) => ({ symbol, currency: 'USD', lastPrice: '11', timestamp: asOf }));
    } else throw new Error('unexpected command');
    return { result, requests: 1 };
  }
  return { calls, read, now: () => Date.parse(asOf), evidence };
}
test('outside window: measure fixed sample and price coverage without retrospective fills or raw data', () => {
  const input = fixture('2027-03-04T13:00:00Z');
  const result = measureTradingPilot(input);
  assert.equal(result.status, 'outside_window');
  assert.equal(result.requests, 525);
  assert.equal(input.calls.filter((a) => a.includes('count=20')).length, 200);
  assert.equal(input.calls.filter((a) => a.includes('count=120')).length, 100);
  assert.deepEqual(result.selected, { NYSE: 34, NASDAQ: 33, AMEX: 33 });
  assert.equal(result.complete, 100);
  assert.equal(result.fresh, 100);
  assert.deepEqual(result.scenarios, []);
  assert.doesNotMatch(
    JSON.stringify(result),
    /TEST|Synthetic|200000|closePrice|lastPrice|isinCode/,
  );
});
test('single-shot limits include authentication and retries, halt before a new CLI and suppress unsafe outputs', () => {
  const input = fixture();
  assert.throws(() => measureTradingPilot({ ...input, evidence: {} }), /permission/);
  assert.equal(input.calls.length, 0);
  const result = measureTradingPilot({
    ...input,
    read(args) {
      return { ...input.read(args), requests: 10 };
    },
  });
  assert.equal(result.status, 'request_limit');
  assert.equal(result.requests, 700);
  assert.equal(input.calls.length, 70);
  let elapsed = 0;
  const timed = measureTradingPilot({
    ...input,
    now: () => input.now() + elapsed,
    read(args, ms) {
      assert.equal(ms, 1200000);
      elapsed = 1200000;
      return input.read(args);
    },
  });
  assert.equal(timed.status, 'timeout');
  assert.equal(input.calls.length, 71);
  const error = measureTradingPilot({
    ...input,
    read() {
      throw new Error('TEST01');
    },
  });
  assert.equal(error.status, 'query_failed');
  assert.doesNotMatch(JSON.stringify(error), /TEST01/);
});
test('same 120 days after one recheck, eight summary rows at open +15 and no stale fills', () => {
  const input = fixture();
  let gap;
  let attempts = 0;
  const result = measureTradingPilot({
    ...input,
    read(args) {
      const data = input.read(args);
      if (args.includes('count=120')) {
        gap ??= args[1];
        if (gap === args[1]) {
          attempts++;
          data.result.data.pop();
        }
      }
      if (args[0] === 'prices')
        for (const p of data.result.data) p.timestamp = '2027-03-04T14:44:29Z';
      return data;
    },
  });
  assert.equal(attempts, 2);
  assert.equal(result.complete, 99);
  assert.equal(result.rechecks, 1);
  assert.equal(result.fresh, 0);
  assert.equal(result.scenarios.length, 8);
  assert.ok(result.scenarios.some((s) => s.allocations > 0));
  assert.ok(result.scenarios.every((s) => s.fills === 0));
  assert.doesNotMatch(
    JSON.stringify(result),
    /TEST|Synthetic|200000|closePrice|lastPrice|isinCode/,
  );
  const normal = measureTradingPilot(fixture());
  assert.equal(normal.status, 'simulated');
  assert.ok(normal.scenarios.some((s) => s.fills === 5 && s.missedPathFills === 4));
  assert.equal(measureTradingPilot(fixture('2027-03-04T14:50:00Z')).status, 'outside_window');
});

test('page cursors must advance, errors and mismatched evidence never become valid gaps', () => {
  for (const failure of [
    'cursor',
    'badTime',
    'changed',
    'invalidRetry',
    'duplicatePrice',
    'emptyMarket',
  ]) {
    const input = fixture();
    let target;
    const result = measureTradingPilot({
      ...input,
      read(args) {
        const data = input.read(args);
        const r = data.result;
        if (args[0] === 'tradable' && failure === 'emptyMarket' && args[1] === 'US_ETC')
          r.data = [];
        if (args[0] === 'stock' && failure === 'changed') r.data[0].isinCode = 'US0378331005';
        if (args[0] === 'candles' && args.includes('count=120')) {
          if (failure === 'cursor') {
            r.data.pop();
            r.omissions = [{ reason: 'next_page' }];
            r.status = 'partial';
            r.page.nextBefore = r.source.before;
          }
          if (failure === 'badTime') r.data[0].timestamp = `${dates[1]}T05:01:00Z`;
          if (failure === 'invalidRetry') {
            if (target === args[1]) r.data[1] = r.data[0];
            else {
              target = args[1];
              r.data.pop();
            }
          }
        }
        if (args[0] === 'prices' && failure === 'duplicatePrice') r.data.push(r.data[0]);
        return data;
      },
    });
    assert.equal(result.status, 'query_failed', failure);
    assert.deepEqual(result.scenarios, []);
  }
});

test('a just-completed regular session sets the selection date', () => {
  const result = measureTradingPilot(fixture('2027-03-04T21:00:00Z', 0));
  assert.equal(result.through, dates[0]);
  assert.equal(result.complete, 100);
  assert.equal(result.status, 'outside_window');
});

test('CLI entry requires an explicit synchronous clearance before spawning', (t) => {
  const spawn = t.mock.method(childProcess, 'spawnSync', () => {
    throw new Error('Unexpected CLI');
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  for (const clearance of [false, Promise.resolve(false)]) {
    let checks = 0;
    const result = measureTradingPilotWithCli(evidence, () => {
      checks++;
      return clearance;
    });
    assert.equal(checks, 1);
    assert.equal(result.status, 'query_failed');
    assert.equal(result.requests, 0);
    assert.equal(spawn.mock.callCount(), 0);
  }
  measureTradingPilotWithCli(evidence, () => true);
  assert.equal(spawn.mock.callCount(), 1);
});
test('consume synthetic CLI stdout on the next page at New York midnight', () => {
  const input = fixture();
  const page = JSON.parse(
    execFileSync(
      process.execPath,
      [
        'tests/toss-agent-cli.mjs',
        'success',
        'candles',
        'DEMO',
        '1d',
        'count=120',
        'before=2026-11-05T05:00:00.000Z',
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    ),
  );
  assert.deepEqual(
    page.data.map((b) => [b.closePrice, b.volume]),
    [
      ['12.50', '200'],
      ['10.00', '100'],
    ],
  );
  let followups = 0;
  const result = measureTradingPilot({
    ...input,
    read(args) {
      if (args.includes('before=2026-11-05T05:00:00.000Z')) {
        followups++;
        return {
          requests: 1,
          result: {
            ...page,
            source: { ...page.source, symbol: args[1] },
            retrievedAt: new Date(input.now()).toISOString(),
          },
        };
      }
      const response = input.read(args);
      if (!followups && args.includes('count=120')) {
        response.result.data.splice(-2);
        response.result.page.nextBefore = page.source.before;
        response.result.omissions = [{ reason: 'next_page' }];
        response.result.status = 'partial';
      }
      return response;
    },
  });
  assert.equal(result.from, '2026-11-04');
  assert.equal(followups, 1);
  assert.equal(result.complete, 100);
  assert.equal(result.rechecks, 0);
  assert.equal(result.requests, 526);
});

test('confirmed delistings and suspensions keep their sample seats but cannot receive signals', () => {
  const input = fixture();
  let count = 0;
  const result = measureTradingPilot({
    ...input,
    read(args) {
      const response = input.read(args);
      if (args[0] === 'stock')
        response.result.data[0].status = ++count % 2 ? 'DELISTED' : 'SUSPENDED';
      return response;
    },
  });
  assert.equal(count, 100);
  assert.equal(result.status, 'simulated');
  assert.ok(result.scenarios.every((s) => s.signals === 0 && s.allocations === 0));
});

test('regular trial finishes history before waiting and reads prices once at open plus 15', () => {
  const input = fixture('2027-03-04T14:30:00Z');
  let now = input.now();
  const prices = [];
  const result = measureTradingPilot({
    ...input,
    now: () => now,
    wait(ms) {
      assert.equal(input.calls.filter((args) => args.includes('count=120')).length, 100);
      now += ms;
    },
    read(args, timeout) {
      if (args[0] !== 'prices') return input.read(args);
      prices.push([new Date(now).toISOString(), timeout]);
      return fixture('2027-03-04T14:45:00Z').read(args);
    },
  });
  assert.deepEqual(prices, [['2027-03-04T14:45:00.000Z', 300000]]);
  assert.equal(result.status, 'simulated');
  assert.equal(result.scenarios.length, 8);
  assert.ok(result.scenarios.some((s) => s.fills > 0));
});

test('regular trial skips prices on holidays, unreachable windows or a late wakeup', () => {
  for (const [start, reason] of [
    ['14:30', 'holiday'],
    ['14:25', 'budget'],
    ['14:50', 'closed'],
    ['14:33', 'late'],
    ['14:33', 'early'],
  ]) {
    const input = fixture(`2027-03-04T${start}:00Z`);
    let now = input.now();
    let waits = 0;
    const result = measureTradingPilot({
      ...input,
      now: () => now,
      wait(ms) {
        waits++;
        now += ms + (reason === 'early' ? -1 : 300000);
      },
      read(args) {
        const response = input.read(args);
        if (args[0] === 'sessions' && reason === 'holiday')
          response.result.data[0].today.regularMarket = null;
        return response;
      },
    });
    assert.equal(waits, ['late', 'early'].includes(reason) ? 1 : 0, reason);
    assert.equal(
      input.calls.some(([command]) => command === 'prices'),
      false,
      reason,
    );
    assert.equal(result.status, 'outside_window', reason);
    assert.deepEqual(result.scenarios, []);
    if (!waits) assert.equal(input.calls.length, 1);
  }
});

test('price lookup is bounded by the window and a late reply never produces a fill', () => {
  const input = fixture('2027-03-04T14:49:59Z');
  let now = input.now();
  let priceBudget;
  const result = measureTradingPilot({
    ...input,
    now: () => now,
    wait: assert.fail,
    read(args, ms) {
      if (args[0] === 'prices') {
        priceBudget = ms;
        now += 1000;
      }
      return input.read(args);
    },
  });
  assert.equal(priceBudget, 1000);
  assert.equal(result.status, 'outside_window');
  assert.deepEqual(result.scenarios, []);
});
