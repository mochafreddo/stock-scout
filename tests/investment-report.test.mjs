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
          regularMarket:
            process.env.TEST_TAMPER === 'closed-first-week' &&
            target >= '2026-11-02' &&
            target <= '2026-11-06'
              ? null
              : {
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
        nextBefore: process.env.TEST_TAMPER === 'older-bars' ? '2026-11-02T00:00:00-05:00' : null,
        candles: [20, 19, 18, 17, 16, 13, 12, 11, 10, 9, 6, 5, 4, 3, 2]
          .filter(
            (day) => process.env.TEST_TAMPER !== 'one-listing-gap' || symbol !== 'S2' || day !== 17,
          )
          .map((d) => ({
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

async function reportFetch(url, init) {
  const log = (event) => appendFileSync(process.env.REPORT_TRACE, JSON.stringify(event) + '\n');
  if (url === 'https://www.sec.gov/files/company_tickers_exchange.json') {
    log({ kind: 'sec' });
    return Response.json({
      fields: ['ticker', 'exchange', 'cik'],
      data: [[process.env.TEST_BUDGET_STAGE ? 'S1' : 'S19', 'NYSE', 123]],
    });
  }
  if (url === 'https://data.sec.gov/submissions/CIK0000000123.json') {
    if (process.env.TEST_BUDGET_STAGE) log({ kind: 'submissions' });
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
  const openRouter = url === 'https://openrouter.ai/api/v1/responses';
  if (openRouter || url === 'https://api.openai.com/v1/responses') {
    log(
      openRouter
        ? {
            kind: 'openrouter',
            body,
            redirect: init.redirect,
            authenticated:
              new Headers(init.headers).get('authorization') === 'Bearer test-router-key',
          }
        : { kind: 'model', method: init.method, redirect: init.redirect, body },
    );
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
}

const opinion = {
  opinions: [
    {
      symbol: 'S20',
      action: 'buy',
      reason: ['trend_flat'],
      refs: ['S20.bars', 'S20.quote'],
    },
  ],
  feedback: {
    text: ['quote_supports', 'earnings_unknown'],
    refs: ['S20.quote', 'S20.earnings'],
  },
};
function openReport(t, response = opinion, { natural = false, ...options } = {}) {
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
      const { mockReportCli } = await import(${JSON.stringify(new URL('./toss-cli-helper.mjs', import.meta.url).href)});
      await mockReportCli((${tossSteps})(process.argv.slice(2)));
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
          if (process.env.TEST_TAMPER==='quote-age-mismatch' && process.argv[2]==='prices') {
            value.data[0].priceAge.seconds += 1;
          }
          if (process.env.TEST_TAMPER==='bars' && process.argv[2]==='candles-batch') {
            const item = value.data[0];
            const [first, second, third, fourth, ...rest] = item.data;
            item.data = [
              { ...first, volume: 'invalid', completion: 'discarded' },
              { ...first, volume: '0', completion: 'unknown', inProgress: 'unknown' },
              { ...first, volume: '0.000', completion: 'complete', inProgress: false },
              { ...first, volume: '0', completion: { unexpected: 'foreign text' }, inProgress: 'foreign text' },
              second, { ...second, highPrice: '12' }, second,
              third, { ...third, currency: 'CAD' }, third,
              { ...fourth, currency: 'CAD' },
              ...rest,
            ];
          }
          if (process.env.TEST_TAMPER==='collection-times') {
            if (process.argv[2]==='rankings') {
              value.retrievedAt = '2026-11-27T12:00:10Z';
              value.source.rankedAt = process.env.TEST_RANKED_AT ?? '2026-11-27T12:00:08Z';
            }
            if (process.argv[2]==='prices') {
              value.retrievedAt = '2026-11-27T12:00:22Z';
              const quotes = [
                ['2026-11-27T12:00:08Z', 14],
                ['2026-11-27T11:45:30Z', 892],
                ['2026-11-27T12:00:30Z', null, 'timestamp_future'],
                [null, null, 'timestamp_null'],
              ];
              for (const [i,row] of value.data.entries()) {
                const [timestamp, seconds, unavailableReason] = quotes[i];
                row.timestamp = timestamp;
                row.priceAge = {seconds, thresholdSeconds: 900, exceedsThreshold: seconds === null ? null : false,
                  ...(unavailableReason ? {unavailableReason} : {})};
              }
            }
          }
          if (process.env.TEST_TAMPER==='quote-ages' && process.argv[2]==='prices') {
            value.retrievedAt = '2026-11-27T11:59:00Z';
            const timestamps = ['2026-11-27T11:45:00Z','2026-11-27T11:44:59Z',null,undefined,'2026-11-27T12:01:00Z'];
            const seconds = [840,841,null,null,null];
            const reasons = [null,null,'timestamp_null','timestamp_missing','timestamp_future'];
            for (const [i,row] of value.data.entries()) {
              row.timestamp = timestamps[i];
              row.priceAge = {seconds: seconds[i], thresholdSeconds: 900, exceedsThreshold: i<2 ? false : null,
                ...(reasons[i] ? {unavailableReason: reasons[i]} : {})};
            }
          }
          return write(JSON.stringify(value),...args);
        };
      }
    } else {
      if (process.env.TEST_BUDGET_STAGE) {
        performance.now = () => {
          const expired = process.env.TEST_BUDGET_STAGE === 'bars'
            ? readFileSync(process.env.TEST_CLI_TRACE, 'utf8').includes('"candles-batch"')
            : readFileSync(process.env.REPORT_TRACE, 'utf8').includes('"sec"');
          return expired ? 300000 : 0;
        };
      }
      const fetch = ${reportFetch};
      if (process.env.TEST_TAMPER==='collection-times') {
        const RealDate = Date;
        let now = Number(process.env.TEST_CLOCK_START);
        globalThis.Date = class extends RealDate {
          constructor(...args) { super(...(args.length ? args : [now])); }
          static now() { return now; }
        };
        globalThis.fetch = (url, init) => {
          if (url === 'https://www.sec.gov/files/company_tickers_exchange.json') now += 60000;
          return fetch(url, init);
        };
      } else globalThis.fetch = fetch;
    }
  `,
  );
  const args = natural ? [script, '--send'] : [script, '--at', at, '--send'];
  const result = spawnSync(process.execPath, args, {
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
test('explicit OpenRouter selection sends one Fable medium request to Anthropic', (t) => {
  const out = openReport(t, opinion, {
    STOCK_SCOUT_REPORT_PROVIDER: 'openrouter',
    OPENROUTER_API_KEY: 'test-router-key',
  });
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(
    out.events.map(({ kind }) => kind),
    ['sec', 'openrouter', 'telegram'],
  );
  const request = out.events[1];
  assert.equal(request.authenticated, true);
  assert.equal(request.redirect, 'error');
  assert.equal(request.body.model, 'anthropic/claude-fable-5.2');
  assert.deepEqual(request.body.reasoning, { effort: 'medium' });
  assert.deepEqual(request.body.provider, {
    only: ['anthropic'],
    allow_fallbacks: false,
    require_parameters: true,
  });
  assert.equal(request.body.store, false);
  assert.equal(request.body.text.format.type, 'json_object');
  assert.ok(JSON.parse(request.body.input).listings.some(({ symbol }) => symbol === 'S20'));
});

for (const [label, options] of [
  ['missing OpenRouter key', { STOCK_SCOUT_REPORT_PROVIDER: 'openrouter' }],
  ['unknown report provider', { STOCK_SCOUT_REPORT_PROVIDER: 'open-route' }],
]) {
  test(label + ' defers without sending a model request', (t) => {
    const out = openReport(t, opinion, options);
    assert.equal(out.code, 2, out.stderr);
    assert.equal(JSON.parse(out.stdout).reason, 'MODEL_CONFIG');
    assert.deepEqual(
      out.events.map(({ kind }) => kind),
      ['sec', 'telegram'],
    );
  });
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
    '주봉 방향이 뚜렷하지 않습니다.',
    at,
    '2026-11-27T11:55:00Z',
    '프로그램 사용 피드백',
    '공식 실적 발표 시점을 확인하지 못했습니다.',
  ])
    assert.ok(text.includes(part), part);
  assert.doesNotMatch(out.stdout + out.stderr, /dummy-model-key|거래대금 순위와 수정 일봉/);
});

for (const [label, response, flags, expected] of [
  [
    'no recommendations',
    { opinions: [], feedback: { text: ['ranking_scope'], refs: ['ranking'] } },
    {},
    '추천 종목 없음',
  ],
  [
    'an order instruction with valid market-only references',
    {
      opinions: [{ symbol: 'S1', action: 'buy', reason: '10달러에 5주 매수', refs: ['S1.quote'] }],
      feedback: { text: '공식 발표 확인', refs: ['ranking'] },
    },
    {},
    'MODEL_RESPONSE_INVALID',
  ],
  [
    'a fabricated source claim in market-only feedback',
    { opinions: [], feedback: { text: '공식 발표 확인', refs: ['ranking'] } },
    {},
    'MODEL_RESPONSE_INVALID',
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
    { opinions: [], feedback: { text: ['ranking_scope'], refs: ['S1.uncollected'] } },
    {},
    'MODEL_RESPONSE_INVALID',
  ],
  ['a failed request', opinion, { TEST_MODEL: 'failed' }, 'MODEL_CALL_FAILED'],
  [
    'an unexpected model tool call',
    { opinions: [], feedback: { text: ['ranking_scope'], refs: ['ranking'] } },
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
    assert.doesNotMatch(text, /10달러에 5주|공식 발표 확인/);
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
    { opinions: [], feedback: { text: ['bars_limited'], refs: ['S1.bars'] } },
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

for (const [page, tamper] of [
  ['no older page', ''],
  ['an older page', 'older-bars'],
]) {
  test('full daily-bar coverage does not support a limitation with ' + page, (t) => {
    const out = openReport(
      t,
      { opinions: [], feedback: { text: ['bars_limited'], refs: ['S1.bars'] } },
      { TEST_SYMBOL_COUNT: '1', TEST_TAMPER: tamper },
    );
    const market = JSON.parse(out.events.find(({ kind }) => kind === 'model').body.input);
    const [listing] = market.listings;
    assert.equal(listing.bars.length, 15);
    assert.deepEqual(listing.missingDates, []);
    assert.equal(listing.olderBarPages, tamper ? 'yes' : 'no');
    assert.equal(out.code, 2, out.stdout);
    assert.equal(JSON.parse(out.stdout).reason, 'MODEL_RESPONSE_INVALID');
    assert.match(out.events.at(-1).body.text, /MODEL_RESPONSE_INVALID/);
  });
}

test('empty opinions show daily coverage once per listing even when feedback cites only one', (t) => {
  const out = openReport(
    t,
    { opinions: [], feedback: { text: ['trend_flat'], refs: ['S1.bars'] } },
    { TEST_SYMBOL_COUNT: '2', TEST_TAMPER: 'one-listing-gap' },
  );
  assert.equal(out.code, 0, out.stdout);
  const text = out.events.at(-1).body.text;
  assert.match(text, /S1[^\n]*판단 대상 주 일봉 15\/15 확보 · 과거 페이지 없음/);
  assert.match(
    text,
    /S2[^\n]*판단 대상 주 일봉 14\/15 확보 · 미확보 2026-11-17 · 과거 페이지 없음/,
  );
  assert.equal(text.match(/토스 수정 일봉/g)?.length, 2);
});

test('the report shows an older page alongside full daily coverage', (t) => {
  const out = openReport(
    t,
    { opinions: [], feedback: { text: ['trend_flat'], refs: ['S1.bars'] } },
    { TEST_SYMBOL_COUNT: '1', TEST_TAMPER: 'older-bars' },
  );
  assert.equal(out.code, 0, out.stdout);
  const text = out.events.at(-1).body.text;
  assert.match(text, /판단 대상 주 일봉 15\/15 확보 · 과거 페이지 있음/);
  assert.doesNotMatch(text, /자료 한계 · next_page/);
});

for (const [scenario, reason, feedback, feedbackRefs, invalid] of [
  ['conflicting opinion', ['trend_up', 'trend_down'], ['ranking_scope'], ['ranking'], true],
  ['conflicting feedback', ['trend_down'], ['trend_flat'], ['S1.bars'], true],
  ['conflict within feedback', ['trend_flat'], ['trend_down', 'trend_up'], ['S2.bars'], true],
  ['ambiguous feedback', ['trend_flat'], ['trend_up', 'trend_down'], ['S1.bars', 'S2.bars'], false],
  ['different listings', ['trend_down'], ['trend_up'], ['S2.bars'], false],
  ['consistent feedback', ['trend_flat'], ['trend_flat'], ['S1.bars'], false],
]) {
  test('attributed weekly trends: ' + scenario, (t) => {
    const out = openReport(
      t,
      {
        opinions: [{ symbol: 'S1', action: 'buy', reason, refs: ['S1.bars'] }],
        feedback: { text: feedback, refs: feedbackRefs },
      },
      { TEST_SYMBOL_COUNT: '2' },
    );
    assert.deepEqual(
      out.events.map(({ kind }) => kind).filter((kind) => kind === 'model' || kind === 'telegram'),
      ['model', 'telegram'],
    );
    assert.equal(out.code, invalid ? 2 : 0, out.stdout + out.stderr);
    if (invalid) {
      assert.equal(JSON.parse(out.stdout).reason, 'MODEL_RESPONSE_INVALID');
      assert.match(out.events.at(-1).body.text, /분석 보류/);
    } else assert.equal(JSON.parse(out.stdout).status, 'analyzed');
  });
}

test('a daily-bar gap in another listing does not support the opinion', (t) => {
  const out = openReport(
    t,
    {
      opinions: [{ symbol: 'S1', action: 'defer', reason: ['bars_limited'], refs: ['S1.bars'] }],
      feedback: { text: ['bars_limited'], refs: ['S2.bars'] },
    },
    { TEST_SYMBOL_COUNT: '2', TEST_TAMPER: 'one-listing-gap' },
  );
  const market = JSON.parse(out.events.find(({ kind }) => kind === 'model').body.input);
  assert.deepEqual(
    market.listings.map(({ symbol, missingDates }) => [symbol, missingDates]),
    [
      ['S1', []],
      ['S2', ['2026-11-17']],
    ],
  );
  assert.equal(out.code, 2, out.stdout);
  assert.match(out.events.at(-1).body.text, /MODEL_RESPONSE_INVALID/);
});

test('program feedback can cite multiple listings when one cited listing has a daily-bar gap', (t) => {
  const out = openReport(
    t,
    { opinions: [], feedback: { text: ['bars_limited'], refs: ['S1.bars', 'S2.bars'] } },
    { TEST_SYMBOL_COUNT: '2', TEST_TAMPER: 'one-listing-gap' },
  );
  const market = JSON.parse(out.events.find(({ kind }) => kind === 'model').body.input);
  assert.deepEqual(
    market.listings.map(({ missingDates }) => missingDates),
    [[], ['2026-11-17']],
  );
  assert.equal(out.code, 0, out.stdout);
  assert.match(out.events.at(-1).body.text, /프로그램 사용 피드백\n판단에 필요한 주간 일봉 범위를/);
  assert.match(
    out.events.at(-1).body.text,
    /판단 대상 주 일봉 14\/15 확보 · 미확보 2026-11-17 · 과거 페이지 없음/,
  );
});

test('an entirely closed week leaves the required daily-bar scope unestablished', (t) => {
  const out = openReport(
    t,
    { opinions: [], feedback: { text: ['bars_limited'], refs: ['S1.bars'] } },
    { TEST_SYMBOL_COUNT: '1', TEST_TAMPER: 'closed-first-week' },
  );
  const market = JSON.parse(out.events.find(({ kind }) => kind === 'model').body.input);
  assert.equal(market.calendar.gap, 'NO_WEEKLY_CLOSE');
  assert.match(
    out.events.at(-1).body.text,
    /판단 대상 주 일봉 확보 여부 미확인 · 과거 페이지 미확인/,
  );
  assert.deepEqual(market.listings[0].missingDates, []);
  assert.equal(out.code, 0, out.stdout);
  assert.equal(JSON.parse(out.stdout).status, 'analyzed');
  const telegram = out.events.at(-1).body.text;
  assert.match(telegram, /판단에 필요한 주간 일봉 범위를 모두 확보하지 못해/);
  assert.doesNotMatch(telegram, /MISSING_BAR/);
});

test('a mismatched query-time price age excludes the quote batch but keeps both listings', (t) => {
  const out = openReport(
    t,
    { opinions: [], feedback: { text: ['quote_limited'], refs: ['S1.quote'] } },
    { TEST_TAMPER: 'quote-age-mismatch', TEST_SYMBOL_COUNT: '2' },
  );
  assert.equal(out.code, 0, out.stderr);
  const market = JSON.parse(out.events.find((e) => e.kind === 'model').body.input);
  assert.deepEqual(
    market.listings.map(({ symbol, quote, quoteGap }) => [symbol, quote, quoteGap]),
    [
      ['S1', null, 'QUOTE_UNCONFIRMED'],
      ['S2', null, 'QUOTE_UNCONFIRMED'],
    ],
  );
});

test('the report sends equal daily observations once and retains valid USD bars with dated gaps', (t) => {
  const out = openReport(
    t,
    {
      opinions: [
        { symbol: 'S1', action: 'buy', reason: ['trend_flat', 'bars_limited'], refs: ['S1.bars'] },
      ],
      feedback: { text: ['bars_limited'], refs: ['S1.bars'] },
    },
    { TEST_TAMPER: 'bars', TEST_SYMBOL_COUNT: '1' },
  );
  assert.equal(out.code, 0, out.stderr);
  const market = JSON.parse(out.events.find((e) => e.kind === 'model').body.input);
  const [listing] = market.listings;
  assert.deepEqual(listing.missingDates, ['2026-11-17', '2026-11-18', '2026-11-19']);
  assert.equal(listing.bars.length, 12);
  assert.deepEqual(
    listing.bars
      .filter(({ timestamp }) => timestamp.startsWith('2026-11-20'))
      .map(({ volume }) => volume),
    ['0'],
  );
  assert.deepEqual(
    listing.barProviderFinality.filter(({ date }) => date === '2026-11-20'),
    [
      { date: '2026-11-20', completion: 'unknown', inProgress: 'unknown' },
      { date: '2026-11-20', completion: 'complete', inProgress: false },
      { date: '2026-11-20', completion: 'unknown', inProgress: 'unknown' },
    ],
  );
  assert.deepEqual(listing.barExclusions, [
    { date: '2026-11-19', reason: 'CONFLICTING_BAR' },
    { date: '2026-11-18', reason: 'CONFLICTING_BAR' },
    { date: '2026-11-17', reason: 'CURRENCY_CONFLICT' },
  ]);
  const telegram = out.events.find(({ kind }) => kind === 'telegram').body.text;
  assert.match(
    telegram,
    /S1 · 신규 매수\n주봉 방향이 뚜렷하지 않습니다\. 판단에 필요한 주간 일봉 범위를 모두 확보하지 못해/,
  );
  for (const reason of ['MISSING_BAR', 'CONFLICTING_BAR', 'CURRENCY_CONFLICT'])
    assert.ok(telegram.includes('자료 한계 · ' + reason + ' · S1'), telegram);
});

const quoteScenario = { TEST_SYMBOL_COUNT: '5', TEST_TAMPER: 'quote-ages' };
test('report-time prices keep the strict threshold, unknown source times and retrieval context', (t) => {
  const out = openReport(
    t,
    {
      opinions: [{ symbol: 'S1', action: 'buy', reason: ['quote_supports'], refs: ['S1.quote'] }],
      feedback: { text: ['quote_limited'], refs: ['S2.quote', 'S3.quote', 'S4.quote', 'S5.quote'] },
    },
    quoteScenario,
  );
  assert.equal(out.code, 0, out.stdout);
  const quotes = JSON.parse(out.events.find((e) => e.kind === 'model').body.input).listings.map(
    (l) => l.quote,
  );
  assert.deepEqual(
    quotes.map((q) => [q.classification, q.reportAge.seconds, q.reportAge.thresholdSeconds]),
    [
      ['within_threshold', 900, 900],
      ['reference_price', 901, 900],
      ['timestamp_unknown', null, 900],
      ['timestamp_unknown', null, 900],
      ['timestamp_unknown', null, 900],
    ],
  );
  assert.equal(quotes[1].priceAge.exceedsThreshold, false);
  assert.deepEqual(
    quotes.slice(2).map((q) => q.reportAge.unavailableReason),
    ['timestamp_null', 'timestamp_missing', 'timestamp_future'],
  );
  assert.equal(quotes[2].timestamp, null);
  assert.equal(Object.hasOwn(quotes[3], 'timestamp'), false);
  const text = out.events.at(-1).body.text;
  for (const label of [
    '임계값 이내',
    '참고 가격',
    '원천 시각 미확인',
    '900초',
    '901초',
    '정규장 개장 전',
    '시세 세션 미확인',
    at,
    '11:59:00Z',
  ])
    assert.ok(text.includes(label), label);
});

for (const [symbol, reason, refs] of [
  ['S2', ['quote_limited'], ['S2.quote']],
  ['S3', ['quote_supports'], ['S3.quote', 'S3.bars']],
]) {
  test(symbol + ' cannot justify a current-price claim using a stale or unknown quote', (t) => {
    const out = openReport(
      t,
      {
        opinions: [{ symbol, action: 'buy', reason, refs }],
        feedback: { text: ['ranking_scope'], refs: ['ranking'] },
      },
      quoteScenario,
    );
    assert.equal(out.code, 2, out.stdout);
    assert.match(out.events.at(-1).body.text, /MODEL_RESPONSE_INVALID/);
  });
}

for (const stage of ['bars', 'sec']) {
  test(
    'one collection deadline keeps completed evidence and stops further requests after ' + stage,
    (t) => {
      const out = openReport(
        t,
        {
          opinions: [{ symbol: 'S1', action: 'buy', reason: ['trend_flat'], refs: ['S1.bars'] }],
          feedback: { text: ['earnings_unknown'], refs: ['S1.earnings'] },
        },
        { TEST_SYMBOL_COUNT: '2', TEST_BUDGET_STAGE: stage },
      );
      assert.equal(out.code, 0, out.stdout);
      assert.deepEqual(
        out.events.map((e) => e.kind),
        stage === 'bars' ? ['model', 'telegram'] : ['sec', 'model', 'telegram'],
      );
      const market = JSON.parse(out.events.find((e) => e.kind === 'model').body.input);
      assert.deepEqual(
        market.listings.map((l) => l.symbol),
        ['S1', 'S2'],
      );
      assert.deepEqual(
        out.calls.filter(([cmd]) => cmd === 'prices').length,
        stage === 'bars' ? 0 : 1,
      );
      for (const listing of market.listings) {
        assert.ok(listing.bars.length);
        assert.equal(listing.earnings.reason, 'COLLECTION_BUDGET_EXHAUSTED');
        if (stage === 'bars') assert.equal(listing.quoteGap, 'COLLECTION_BUDGET_EXHAUSTED');
        else assert.ok(listing.quote);
      }
      const text = out.events.at(-1).body.text;
      assert.match(text, /SEC.*COLLECTION_BUDGET_EXHAUSTED/);
      assert.match(text, /S1 · 신규 매수/);
    },
  );
}

test('a natural report uses valid in-run observations and assesses all quotes at collection end', (t) => {
  const out = openReport(
    t,
    {
      opinions: [{ symbol: 'S1', action: 'buy', reason: ['quote_supports'], refs: ['S1.quote'] }],
      feedback: { text: ['quote_limited'], refs: ['S2.quote', 'S3.quote', 'S4.quote'] },
    },
    { natural: true, TEST_TAMPER: 'collection-times', TEST_SYMBOL_COUNT: '4' },
  );
  assert.equal(out.code, 0, out.stdout + out.stderr);
  const market = JSON.parse(out.events.find(({ kind }) => kind === 'model').body.input);
  assert.equal(market.reportAt, '2026-11-27T12:01:00.000Z');
  assert.equal(market.ranking.rankedAt, '2026-11-27T12:00:08Z');
  assert.deepEqual(
    market.listings.map(({ quote }) => quote && [quote.classification, quote.reportAge.seconds]),
    [['within_threshold', 52], ['reference_price', 930], null, ['timestamp_unknown', null]],
  );
  assert.equal(market.listings[3].quote.reportAge.unavailableReason, 'timestamp_null');
  assert.match(
    out.events.at(-1).body.text,
    /회차 시작 2026-11-27T12:00:00\.000Z\n보고 기준 2026-11-27T12:01:00\.000Z/,
  );
});

for (const [name, options] of [
  [
    'natural execution rejects a ranking timestamp after its own retrieval',
    {
      natural: true,
      TEST_RANKED_AT: '2026-11-27T12:00:11Z',
    },
  ],
  ['an explicit cutoff rejects a later ranking even when retrieved after aggregation', {}],
]) {
  test(name, (t) => {
    const out = openReport(t, opinion, {
      TEST_TAMPER: 'collection-times',
      TEST_SYMBOL_COUNT: '4',
      ...options,
    });
    assert.equal(out.code, 2, out.stdout + out.stderr);
    assert.equal(JSON.parse(out.stdout).reason, 'RANKING_TIME_UNCONFIRMED');
    assert.ok(!out.events.some(({ kind }) => kind === 'model'));
  });
}
