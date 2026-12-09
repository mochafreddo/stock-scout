import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fixture, readRequests } from './toss-cli-helper.mjs';

const at = '2026-11-27T12:00:00Z';
const script = new URL('../scripts/investment-report.ts', import.meta.url).pathname;

test('an explicit US holiday stops before the model and Telegram', (t) => {
  const f = fixture();
  t.after(f.close);
  const result = spawnSync(process.execPath, [script, '--at', at, '--send'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      TOSS_STATE_DIR: f.directory,
      NODE_OPTIONS: '--import=' + new URL('./toss-http-mock.mjs', import.meta.url).href,
      TEST_TRACE: f.trace,
      TEST_STEPS: JSON.stringify([
        {
          path: '/api/v1/market-calendar/US',
          body: {
            result: {
              today: { date: '2026-11-27', regularMarket: null },
            },
          },
        },
      ]),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'closed');
  assert.deepEqual(
    readRequests(f.trace).map(({ path }) => path),
    ['/oauth2/token', '/api/v1/market-calendar/US'],
  );
});

function tossSteps([command, target]) {
  const symbols = Array.from(
    { length: Number(process.env.TEST_SYMBOL_COUNT ?? '20') },
    (_, i) => 'S' + (i + 1),
  );
  const step = (path, result) => ({ path: '/api/v1/' + path, body: { result } });
  const stock = (symbol) =>
    step('stocks', [
      {
        symbol,
        name: symbol,
        englishName: symbol,
        market: 'NYSE',
        isinCode: '',
        status: 'ACTIVE',
        securityType: 'STOCK',
        isCommonShare: true,
        currency: 'USD',
        sharesOutstanding: '1000',
      },
    ]);
  if (command === 'holdings' || command === 'buying-power') return [];
  if (command === 'sessions')
    return [
      step('market-calendar/US', {
        today: {
          date: target,
          regularMarket: {
            startTime: target + 'T09:30:00-05:00',
            endTime: target + 'T16:00:00-05:00',
          },
        },
      }),
    ];
  if (command === 'rankings')
    return [
      step('rankings', {
        rankedAt: '2026-11-27T11:00:00Z',
        rankings: symbols.map((symbol, i) => ({
          symbol,
          rank: i + 1,
          currency: 'USD',
          tradingVolume: '10',
          tradingAmount: '100',
          price: { lastPrice: '10', basePrice: '10', changeRate: '0' },
        })),
      }),
    ];
  if (command === 'stock') return [stock(target)];
  if (command === 'candles-batch')
    return target.split(',').flatMap((symbol) => [
      stock(symbol),
      step('candles', {
        nextBefore: null,
        candles: [20, 19, 18, 17, 16, 13, 12, 11, 10, 9, 6, 5, 4, 3, 2].map((d) => ({
          timestamp: '2026-11-' + String(d).padStart(2, '0') + 'T00:00:00-05:00',
          openPrice: '10',
          lowPrice: '9',
          highPrice: '11',
          closePrice: '10',
          volume: '100',
          currency: 'USD',
        })),
      }),
    ]);
  if (command === 'prices')
    return [
      step(
        'prices',
        target.split(',').map((symbol) => ({
          symbol,
          lastPrice: '10.75',
          currency: 'USD',
          timestamp: '2026-11-27T11:55:00Z',
        })),
      ),
    ];
  throw Error('unexpected CLI request');
}

function reportFetch(url, init) {
  return (async () => {
    const log = (event) => appendFileSync(process.env.REPORT_TRACE, JSON.stringify(event) + '\n');
    if (url === 'https://www.sec.gov/files/company_tickers_exchange.json') {
      log({ kind: 'sec' });
      return Response.json({ fields: ['ticker', 'exchange', 'cik'], data: [['S19', 'NYSE', 123]] });
    }
    if (url === 'https://data.sec.gov/submissions/CIK0000000123.json') {
      return Response.json({
        cik: '0000000123',
        name: 'Sample Company',
        tickers: ['S19'],
        exchanges: ['NYSE'],
        filings: {
          recent: {
            form: ['8-K'],
            acceptanceDateTime: ['2026-11-24T20:00:00Z'],
            accessionNumber: ['0000000123-26-000001'],
          },
        },
      });
    }
    if (
      url ===
      'https://www.sec.gov/Archives/edgar/data/123/000000012326000001/0000000123-26-000001.txt'
    ) {
      return new Response(
        '<DOCUMENT>\n<TYPE>EX-99.1\n<FILENAME>results.htm\n<TEXT><html><body>Sample Company will release its third quarter 2026 financial results at 11:00 a.m. Eastern Time on November 27, 2026.</body></html></TEXT>\n</DOCUMENT>',
      );
    }
    const body = JSON.parse(await new Response(init.body).text());
    if (url === 'https://api.openai.com/v1/responses') {
      log({ kind: 'model', method: init.method, redirect: init.redirect, body });
      if (process.env.TEST_MODEL === 'failed')
        return new Response('private error body', { status: 503 });
      if (process.env.TEST_MODEL === 'oversized') return new Response('x'.repeat(262145));
      return Response.json({
        status: 'completed',
        output: [
          ...(process.env.TEST_MODEL === 'extra_action' ? [{ type: 'function_call' }] : []),
          {
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: process.env.OPINION }],
          },
        ],
      });
    }
    if (url === 'https://api.telegram.org/bot123:dummy/sendMessage') {
      log({ kind: 'telegram', body });
      return Response.json({
        ok: true,
        result: { message_id: 3, chat: { type: 'private', id: 123 } },
      });
    }
    throw Error('unexpected external request');
  })();
}

const opinion = {
  opinions: [
    {
      symbol: 'S20',
      action: 'buy',
      reason: '거래대금 순위와 수정 일봉을 함께 검토했습니다.',
      refs: ['S20.bars', 'S20.quote'],
    },
  ],
  feedback: {
    text: '시세로 최근 가격을 확인했고 실적 일정은 확인하지 못했습니다.',
    refs: ['S20.quote', 'S20.earnings'],
  },
};
function openReport(t, response = opinion, options = {}) {
  const f = fixture();
  t.after(f.close);
  const trace = join(f.directory, 'report.jsonl');
  writeFileSync(trace, '');
  const mock = join(f.directory, 'report-mock.mjs');
  writeFileSync(
    mock,
    `
    import { appendFileSync, readFileSync } from 'node:fs';
    if (process.argv[1].endsWith('/toss.ts')) {
      process.env.TEST_CLOCK_START = String(Number(process.env.TEST_CLOCK_START) + 120000 * readFileSync(process.env.TEST_CLI_TRACE, 'utf8').split('\\n').length);
      process.env.TEST_STEPS = JSON.stringify((${tossSteps})(process.argv.slice(2)));
      await import(${JSON.stringify(new URL('./toss-http-mock.mjs', import.meta.url).href)});
      if (process.env.TEST_TAMPER) {
        const write=process.stdout.write.bind(process.stdout);
        process.stdout.write = (chunk,...args) => {
          const value=JSON.parse(chunk);
          if (process.env.TEST_TAMPER==='calendar' && process.argv[2]==='sessions') value.source.date='2026-11-01';
          if (process.env.TEST_TAMPER==='sources') {
            if (process.argv[2]==='stock' && process.argv[3]==='S2') value.source.endpoint='/api/v1/prices';
            if (process.argv[2]==='candles-batch') value.data[0].source.date='2026-11-13';
            if (process.argv[2]==='prices') value.data[0].market='NASDAQ';
          }
          return write(JSON.stringify(value),...args);
        };
      }
    } else {
      globalThis.fetch = ${reportFetch};
    }
  `,
  );
  const result = spawnSync(process.execPath, [script, '--at', at, '--send'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      TOSS_STATE_DIR: f.directory,
      TEST_TRACE: f.trace,
      TEST_CLOCK_START: String(Date.parse(at)),
      TEST_CLI_TRACE: f.cliTrace,
      NODE_OPTIONS: '--import=' + mock,
      STOCK_SCOUT_ALERT_STATE_DIR: f.directory,
      REPORT_TRACE: trace,
      OPINION: JSON.stringify(response),
      OPENAI_MODEL: 'test-model',
      OPENAI_API_KEY: 'dummy-model-key',
      TELEGRAM_BOT_TOKEN: '123:dummy',
      TELEGRAM_CHAT_ID: '123',
      STOCK_SCOUT_SEC_USER_AGENT: 'Synthetic test test@example.invalid',
      ...options,
    },
  });
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    events: readRequests(trace),
    calls: readRequests(f.cliTrace),
  };
}
test('the model can select a flat twentieth listing with adjusted daily bars, quotes and an official earnings gap', (t) => {
  const out = openReport(t);
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(
    out.events.map((e) => e.kind),
    ['sec', 'model', 'telegram'],
  );
  const { method, redirect, body } = out.events[1];
  assert.deepEqual(
    [method, redirect, body.model, body.store],
    ['POST', 'error', 'test-model', false],
  );
  const market = JSON.parse(body.input);
  assert.equal(market.listings.length, 20);
  const last = market.listings[19];
  assert.ok(last.quote, last.quoteGap);
  assert.deepEqual(
    [
      last.symbol,
      last.rank,
      last.bars.at(-1).closePrice,
      last.quote.lastPrice,
      last.earnings.reason,
    ],
    ['S20', 20, '10', '10.75', 'ISSUER_IDENTITY_UNCONFIRMED'],
  );
  const earnings = market.listings[18].earnings;
  assert.equal(earnings.status, 'inside', earnings.reason);
  assert.ok(earnings.sources[0].endsWith('/results.htm'));
  assert.ok(out.calls.some((args) => args.join(' ') === 'rankings MARKET_TRADING_AMOUNT 1d 20'));
  const text = out.events[2].body.text;
  for (const part of [
    'S20',
    '신규 매수',
    opinion.opinions[0].reason,
    at,
    '2026-11-27T11:55:00Z',
    '프로그램 사용 피드백',
    opinion.feedback.text,
  ])
    assert.ok(text.includes(part), part);
  assert.doesNotMatch(out.stdout + out.stderr, /dummy-model-key|거래대금 순위와 수정 일봉/);
});

for (const [label, response, flags, expected] of [
  [
    'no recommendations',
    { opinions: [], feedback: { text: '순위를 확인했습니다.', refs: ['ranking'] } },
    {},
    '추천 종목 없음',
  ],
  ['invalid listing', opinion, {}, 'MODEL_RESPONSE_INVALID'],
  [
    'a different listing’s evidence',
    { ...opinion, opinions: [{ ...opinion.opinions[0], symbol: 'S1', refs: ['S2.quote'] }] },
    {},
    'MODEL_RESPONSE_INVALID',
  ],
  [
    'unknown feedback reference',
    { opinions: [], feedback: { text: '피드백', refs: ['S1.uncollected'] } },
    {},
    'MODEL_RESPONSE_INVALID',
  ],
  ['a failed request', opinion, { TEST_MODEL: 'failed' }, 'MODEL_CALL_FAILED'],
  [
    'an unexpected model tool call',
    { opinions: [], feedback: { text: '검토', refs: ['ranking'] } },
    { TEST_MODEL: 'extra_action' },
    'MODEL_RESPONSE_INVALID',
  ],
  ['an oversized response', opinion, { TEST_MODEL: 'oversized' }, 'MODEL_RESPONSE_INVALID'],
]) {
  test(label + ' reaches the designated chat exactly once', (t) => {
    const out = openReport(t, response, { TEST_SYMBOL_COUNT: '2', ...flags });
    const success = label === 'no recommendations';
    assert.equal(out.code, success ? 0 : 2, out.stderr);
    const models = out.events.filter((e) => e.kind === 'model');
    const deliveries = out.events.filter((e) => e.kind === 'telegram');
    assert.equal(models.length, 1);
    assert.equal(deliveries.length, 1);
    const text = deliveries[0].body.text;
    assert.ok(text.includes(expected));
    assert.equal(text.includes('분석 보류'), !success);
    assert.doesNotMatch(out.stdout + out.stderr + text, /private error body|dummy-model-key/);
  });
}

test('calendar evidence for another trade date defers without a model call', (t) => {
  const out = openReport(t, opinion, { TEST_TAMPER: 'calendar' });
  assert.equal(out.code, 2);
  assert.deepEqual(
    out.events.map((e) => e.kind),
    ['telegram'],
  );
  assert.ok(out.events[0].body.text.includes('CLI_RESULT_UNAVAILABLE'));
});
test('unmatched stock, bar and quote evidence is excluded with its gap', (t) => {
  const out = openReport(
    t,
    { opinions: [], feedback: { text: '자료가 부족합니다.', refs: ['S1.bars'] } },
    { TEST_TAMPER: 'sources', TEST_SYMBOL_COUNT: '2' },
  );
  assert.equal(out.code, 0, out.stderr);
  const market = JSON.parse(out.events.find((e) => e.kind === 'model').body.input);
  assert.deepEqual(
    market.listings.map((l) => l.symbol),
    ['S1'],
  );
  const [l] = market.listings;
  assert.deepEqual(
    [l.bars, l.barGaps, l.quote, l.quoteGap],
    [[], ['CANDLE_SOURCE_UNCONFIRMED'], null, 'QUOTE_UNCONFIRMED'],
  );
  assert.deepEqual(market.ranking.held, [
    { symbol: 'S2', rank: 2, reason: 'IDENTITY_UNCONFIRMED' },
  ]);
});
