import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { accounts, fixture, readRequests, selectAccount } from './toss-cli-helper.mjs';

const at = '2026-11-27T12:00:00Z';
const holding = (symbol) => ({
  symbol,
  name: symbol,
  marketCountry: 'US',
  currency: 'USD',
  quantity: '17.1250',
  averagePurchasePrice: '135.2400',
  lastPrice: '137.13',
  marketValue: { purchaseAmount: '2315.985', amount: '2348.35125', amountAfterCost: '2348.11' },
  profitLoss: {
    amount: '32.36625',
    amountAfterCost: '32.11',
    rate: '0.013',
    rateAfterCost: '0.012',
  },
  dailyProfitLoss: { amount: '-0.25', rate: '-0.01' },
  cost: { commission: '0.99' },
});
const dual = { krw: '908071', usd: '1246.98' };
const summary = {
  totalPurchaseAmount: dual,
  marketValue: { amount: dual, amountAfterCost: dual },
  profitLoss: { amount: dual, amountAfterCost: dual, rate: '0', rateAfterCost: '0' },
  dailyProfitLoss: { amount: dual, rate: '0' },
};
const feedback = { text: ['ranking_scope'], refs: ['ranking'] };

function steps(command, target, scenario) {
  const ok = (name, result) => ({ path: '/api/v1/' + name, body: { result } });
  const stock = (symbol, market = 'NYSE') => ({
    symbol,
    name: symbol,
    englishName: symbol,
    market,
    isinCode: '',
    status: 'ACTIVE',
    securityType: symbol === 'UNTYPED' ? 'NEW_TYPE' : 'STOCK',
    isCommonShare: true,
    currency: 'USD',
    sharesOutstanding: '10000',
  });
  switch (command) {
    case 'account-snapshot':
      return [
        scenario.accounts,
        scenario.holdingsFailure ?? ok('holdings', scenario.holdings),
        scenario.accounts,
        ok('buying-power', scenario.power),
      ];
    case 'holdings':
      return [scenario.accounts, ok('holdings', scenario.holdings)];
    case 'buying-power':
      return [scenario.accounts, ok('buying-power', scenario.power)];
    case 'sessions':
      return [
        ok('market-calendar/US', {
          today: {
            date: target,
            regularMarket: {
              startTime: target + 'T09:30:00-05:00',
              endTime: target + 'T16:00:00-05:00',
            },
          },
        }),
      ];
    case 'rankings':
      return [ok('rankings', scenario.rankings)];
    case 'stock': {
      const rows = [stock(target)];
      if (target === 'DUAL') rows.push(stock(target, 'NASDAQ'));
      if (target === 'INCOMPLETE') rows.push({ ...rows[0], isinCode: 'invalid' });
      return [ok('stocks', rows)];
    }
    case 'candles-batch':
      return target.split(',').flatMap((symbol) => [
        ok('stocks', [stock(symbol)]),
        ok('candles', {
          candles: [
            {
              timestamp: '2026-11-20T00:00:00-05:00',
              openPrice: '10',
              lowPrice: '9',
              highPrice: '11',
              closePrice: '10',
              volume: '10',
              currency: 'USD',
            },
          ],
          nextBefore: null,
        }),
      ]);
    case 'prices':
      return [
        ok(
          'prices',
          target.split(',').map((symbol) => ({
            symbol,
            lastPrice: '10.50',
            currency: 'USD',
            timestamp: '2026-11-27T11:30:00Z',
          })),
        ),
      ];
    default:
      throw Error('Unexpected query');
  }
}
async function httpResponse(url, init) {
  const payload = new Response(init.body, { headers: init.headers });
  const { appendFileSync } = await import('node:fs');
  const log = (event) => appendFileSync(process.env.REPORT_TRACE, JSON.stringify(event) + '\n');
  if (url === 'https://api.openai.com/v1/responses') {
    log({ model: JSON.parse((await payload.json()).input) });
    return Response.json({
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: process.env.OPINIONS }],
        },
      ],
    });
  }
  if (url === 'https://api.telegram.org/bot123:dummy/sendMessage') {
    log({ text: (await payload.json()).text });
  } else if (url === 'https://api.telegram.org/bot123:dummy/sendDocument') {
    const form = await payload.formData();
    const file = form.get('document');
    log({ document: await file.text(), name: file.name, chat: form.get('chat_id') });
  } else throw Error('Unexpected HTTP request');
  return Response.json({
    ok: true,
    result: { message_id: 1, chat: { type: 'private', id: 123 } },
  });
}

async function report(t, opinions, { reportAt = at, ...overrides } = {}, modelFeedback = feedback) {
  const f = fixture();
  t.after(f.close);
  assert.equal((await selectAccount(f, 741, ['holdings', 'buying-power'])).status, 0);
  const state = join(f.directory, 'report-state');
  mkdirSync(state, { mode: 0o700 });
  const scenario = {
    accounts,
    holdings: {
      ...summary,
      items: [
        holding('COMMON'),
        holding('OUT'),
        { ...holding('KRPRIVATE'), currency: 'KRW', marketCountry: 'KR' },
      ],
    },
    power: { currency: 'USD', cashBuyingPower: '4567.8900' },
    rankings: {
      rankedAt: '2026-11-27T11:00:00Z',
      rankings: ['COMMON', 'NEW'].map((symbol, i) => ({
        symbol,
        rank: i + 1,
        currency: 'USD',
        tradingVolume: '20',
        tradingAmount: '200',
        price: { lastPrice: '10', basePrice: '10', changeRate: '0' },
      })),
    },
    ...overrides,
  };
  const trace = join(f.directory, 'report.jsonl');
  const mock = join(f.directory, 'http.mjs');
  writeFileSync(
    mock,
    `
    if (process.argv[1].endsWith('/toss.ts')) {
      const { mockReportCli } = await import(${JSON.stringify(new URL('./toss-cli-helper.mjs', import.meta.url).href)});
      const [command, target] = process.argv.slice(2);
      await mockReportCli((${steps})(command, target, JSON.parse(process.env.SCENARIO)));
    } else {
      globalThis.fetch = ${httpResponse};
    }
  `,
  );
  const run = () =>
    spawnSync(process.execPath, ['scripts/investment-report.ts', '--at', reportAt, '--send'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        TOSS_STATE_DIR: f.directory,
        STOCK_SCOUT_ALERT_STATE_DIR: state,
        NODE_OPTIONS: '--import=' + mock,
        TEST_TRACE: f.trace,
        TEST_CLI_TRACE: f.cliTrace,
        TEST_CLOCK_START: String(Date.parse(at)),
        SCENARIO: JSON.stringify(scenario),
        REPORT_TRACE: trace,
        OPINIONS: JSON.stringify({ opinions, feedback: modelFeedback }),
        OPENAI_API_KEY: 'model-secret',
        OPENAI_MODEL: 'synthetic',
        TELEGRAM_BOT_TOKEN: '123:dummy',
        TELEGRAM_CHAT_ID: '123',
      },
    });
  const result = run();
  const events = readRequests(trace);
  return {
    model: events.find((e) => e.model)?.model,
    text: events.find((e) => e.text)?.text,
    calls: readRequests(f.cliTrace),
    rerun: run,
    readEvents: () => readRequests(trace),
    result,
  };
}
const opinion = (symbol, action) => ({
  symbol,
  action,
  reason: ['bars_limited'],
  refs: [symbol + '.bars'],
});

test('the account and rankings share verified listings and expose only approved USD fields to the model', async (t) => {
  const { model, calls, text, result } = await report(t, [
    opinion('OUT', 'sell'),
    opinion('COMMON', 'add'),
    opinion('NEW', 'buy'),
  ]);
  assert.deepEqual(model.listings.map((l) => l.symbol).sort(), ['COMMON', 'NEW', 'OUT']);
  assert.deepEqual(
    model.account.holdings,
    ['COMMON', 'OUT'].map((symbol) => ({
      symbol,
      quantity: '17.1250',
      averagePurchasePriceUSD: '135.2400',
      marketValueUSD: '2348.35125',
    })),
  );
  assert.equal(model.account.cashBuyingPowerUSD, '4567.8900');
  assert.doesNotMatch(
    JSON.stringify(model),
    /accountAlias|accountSeq|cost|accountNo|KRPRIVATE|908071|1246\.98|99887766554|profitLoss|2348\.11|synthetic-secret|synthetic-token|"primary"/i,
  );
  assert.deepEqual(
    calls.filter(([cmd]) => ['account-snapshot', 'holdings', 'buying-power'].includes(cmd)),
    [['account-snapshot']],
  );
  assert.deepEqual(
    calls
      .filter(([cmd]) => cmd === 'candles-batch')
      .flatMap(([, symbols]) => symbols.split(','))
      .sort(),
    ['COMMON', 'NEW', 'OUT'],
  );
  for (const l of model.listings) assert.ok(l.bars.length, JSON.stringify([l.symbol, l.barGaps]));
  assert.equal(result.status, 0, result.stdout + ' ' + result.stderr);
  for (const s of [
    'OUT · 매도',
    'COMMON · 추가 매수',
    'NEW · 신규 매수',
    '판단에 필요한 주간 일봉 범위를 모두 확보하지 못해',
    '미국 거래대금 순위로 신규 검토 범위를 정했습니다.',
  ])
    assert.ok(text.includes(s), text);
  assert.doesNotMatch(text + result.stdout + result.stderr, /17\.125|135\.24|2348\.35|4567\.89/);
});

test('account failures retain independent safe reasons in the model and sent report', async (t) => {
  const { model, text, result } = await report(t, [opinion('NEW', 'buy')], {
    holdingsFailure: {
      path: '/api/v1/holdings',
      status: 400,
      body: { error: { code: 'private-provider-detail', requestId: 'private-request-id' } },
    },
    power: { currency: 'KRW', cashBuyingPower: '20' },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(model.account.holdingsError, 'ACCOUNT_QUERY_FAILED');
  assert.equal(model.account.powerError, 'RESPONSE_INVALID');
  assert.match(text, /보유 조회 실패[^\n]*ACCOUNT_QUERY_FAILED/);
  assert.match(text, /USD 매수 가능 금액 미확인[^\n]*RESPONSE_INVALID/);
  assert.match(text, /NEW · 신규 매수/);
  assert.doesNotMatch(
    JSON.stringify(model) + text,
    /private-provider-detail|private-request-id|99887766554/,
  );
});

test('the model receives the trading amount from the accepted ranking row', async (t) => {
  const rankedAt = '2026-11-27T11:00:00Z';
  const rankings = {
    rankedAt,
    rankings: [
      { symbol: 'COMMON', rank: 1, currency: 'USD', tradingAmount: '100' },
      { symbol: 'NEW', rank: 2, currency: 'EUR', tradingAmount: '200' },
      { symbol: 'COMMON', rank: 21, currency: 'USD', tradingAmount: '900' },
    ].map((row) => ({
      ...row,
      tradingVolume: '10',
      price: { lastPrice: '10', basePrice: '10', changeRate: '0' },
    })),
  };
  const { model, calls, result } = await report(t, [opinion('COMMON', 'hold')], { rankings });
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(
    model.listings.map(({ symbol, rank, tradingAmountUSD }) => [symbol, rank, tradingAmountUSD]),
    [
      ['COMMON', 1, '100'],
      ['NEW', 2, null],
      ['OUT', null, null],
    ],
  );
  assert.equal(model.ranking.rankedAt, rankedAt);
  assert.ok(Date.parse(model.ranking.retrievedAt) >= Date.parse(at));
  assert.deepEqual(model.ranking.omissions, [
    { reason: 'fewer_than_requested' },
    { reason: 'rank_outside_requested_range', rank: 21 },
  ]);
  assert.deepEqual(
    calls.filter(([command]) => ['rankings', 'stock', 'candles-batch', 'prices'].includes(command)),
    [
      ['rankings', 'MARKET_TRADING_AMOUNT', '1d', '20'],
      ['stock', 'COMMON'],
      ['stock', 'NEW'],
      ['stock', 'OUT'],
      ['candles-batch', 'COMMON,NEW,OUT', 'count=100', 'adjusted=true', 'date=2026-11-20'],
      ['prices', 'COMMON,NEW,OUT'],
    ],
  );
});

for (const [label, rankedAt, reportAt, afterRetrieval, expectedSymbols] of [
  ['missing', undefined, at, false, ['NEW', 'OUT']],
  ['after the report time', '2026-11-27T12:01:00Z', at, false, ['OUT']],
  ['after the retrieval time', '2026-11-27T13:00:00Z', '2026-11-27T13:30:00Z', true, ['OUT']],
]) {
  test(`eligible holdings remain reviewable when the ranking timestamp is ${label}`, async (t) => {
    const { model, calls, result } = await report(
      t,
      [opinion('OUT', 'hold')],
      {
        reportAt,
        holdings: { ...summary, items: [holding('OUT')] },
        rankings: {
          rankedAt,
          rankings: [
            {
              symbol: 'NEW',
              rank: 1,
              currency: 'USD',
              tradingVolume: '10',
              tradingAmount: '100',
              price: { lastPrice: '10', basePrice: '10', changeRate: '0' },
            },
          ],
        },
      },
      { text: ['bars_limited'], refs: ['OUT.bars'] },
    );
    assert.equal(result.status, 0, result.stdout);
    const retrievedAt = Date.parse(model.ranking.retrievedAt);
    assert.ok(retrievedAt >= Date.parse(at));
    if (rankedAt) assert.equal(Date.parse(rankedAt) > retrievedAt, afterRetrieval);
    assert.equal(model.ranking.error, rankedAt ? 'RANKING_TIME_UNCONFIRMED' : null);
    assert.equal(model.ranking.rankedAt, null);
    assert.deepEqual(
      model.listings.map(({ symbol }) => symbol),
      expectedSymbols,
    );
    assert.deepEqual(
      model.ranking.omissions.map(({ reason }) => reason),
      rankedAt ? [] : ['fewer_than_requested', 'ranked_at_missing'],
    );
    assert.deepEqual(
      calls.filter(([command]) => command === 'stock'),
      expectedSymbols.map((symbol) => ['stock', symbol]),
    );
  });
}

test('partial holdings keep the verified holding when rankings and USD buying power fail', async (t) => {
  const { model, text, result } = await report(
    t,
    [opinion('OUT', 'hold')],
    {
      holdings: {
        ...summary,
        items: [holding('OUT'), holding('SKIPPED'), holding('DUAL'), { symbol: 'INVALID' }],
      },
      power: { currency: 'KRW', cashBuyingPower: '99871' },
      rankings: null,
    },
    { text: ['bars_limited', 'holdings_limited'], refs: ['OUT.bars', 'holdings'] },
  );
  assert.equal(result.status, 0, result.stdout);
  assert.match(text, /보유 자료 누락으로 개인화된 판단 범위가 제한됩니다/);
  assert.deepEqual(
    model.listings.map((l) => l.symbol),
    ['OUT', 'SKIPPED'],
  );
  assert.equal(model.account.holdingsStatus, 'partial');
  assert.equal(model.account.cashBuyingPowerUSD, null);
  assert.equal(model.ranking.retrievedAt, null);
  assert.equal(model.ranking.error, 'RESPONSE_INVALID');
  assert.doesNotMatch(JSON.stringify(model), /99871|"INVALID"/);
  for (const s of [
    'OUT · 유지',
    'SKIPPED · 판단 보류',
    'DUAL · 판단 보류',
    '미국 보유 일부 미확인',
    'USD 매수 가능 금액 미확인',
    '거래대금 순위 미확인',
  ])
    assert.ok(text.includes(s), s);
});

for (const [label, holdings, expected, status] of [
  ['empty', { ...summary, items: [] }, '미국 보유 종목 없음', 'complete'],
  [
    'empty with an invalid summary',
    { ...summary, profitLoss: {}, items: [] },
    '미국 보유 종목 없음',
    'complete',
  ],
  ['missing the items collection', summary, '미국 보유 일부 미확인', 'partial'],
  ['unavailable', null, '보유 조회 실패 · 개인화된 매도 판단 보류', 'unavailable'],
]) {
  test(label + ' holdings preserve the public ranking review', async (t) => {
    const { model, text, result } = await report(t, [opinion('NEW', 'buy')], { holdings });
    assert.equal(result.status, 0, result.stdout);
    assert.equal(model.account.holdingsStatus, status);
    assert.deepEqual(model.account.holdings, []);
    assert.ok(text.includes(expected), text);
    assert.ok(text.includes('NEW · 신규 매수'));
  });
}

for (const where of ['reason', 'feedback']) {
  test(
    'freeform ' + where + ' cannot retransmit account figures to the chat or job output',
    async (t) => {
      const echo = '보유 수량 열일곱 주와 매수 여력 $4,567.89를 고려했습니다.';
      const op = opinion('OUT', 'sell');
      const { text, result } = await report(
        t,
        [{ ...op, reason: where === 'reason' ? echo : op.reason }],
        {},
        where === 'feedback' ? { ...feedback, text: echo } : feedback,
      );
      assert.doesNotMatch(text + result.stdout + result.stderr, /열일곱|4,567\.89/);
      assert.equal(result.status, 2, result.stdout);
      assert.match(text, /MODEL_RESPONSE_INVALID/);
    },
  );
}
for (const [symbol, action] of [
  ['COMMON', 'buy'],
  ['NEW', 'sell'],
  ['NEW', 'hold'],
  ['NEW', 'add'],
]) {
  test(action + ' is refused for the wrong holding status on ' + symbol, async (t) => {
    const { text, result } = await report(t, [opinion(symbol, action)]);
    assert.equal(result.status, 2, result.stdout);
    assert.match(text, /MODEL_RESPONSE_INVALID/);
  });
}

test('complete holdings support a limitation only when a holding was deferred', async (t) => {
  const limitation = { text: ['holdings_limited'], refs: ['holdings'] };
  const complete = await report(t, [], {}, limitation);
  assert.equal(complete.model.account.holdingsStatus, 'complete');
  assert.deepEqual(complete.model.account.deferred, []);
  assert.equal(complete.result.status, 2, complete.result.stdout);
  assert.match(complete.text, /MODEL_RESPONSE_INVALID/);

  const withDeferred = await report(
    t,
    [],
    { holdings: { ...summary, items: [holding('OUT'), holding('DUAL')] } },
    limitation,
  );
  assert.equal(withDeferred.model.account.holdingsStatus, 'complete');
  assert.deepEqual(
    withDeferred.model.account.deferred.map(({ symbol }) => symbol),
    ['DUAL'],
  );
  assert.equal(withDeferred.result.status, 0, withDeferred.result.stdout);
  assert.match(withDeferred.text, /보유 자료 누락으로 개인화된 판단 범위가 제한됩니다/);
});

test('an unavailable account source cannot support a positive claim in model feedback', async (t) => {
  const { text, result } = await report(
    t,
    [opinion('OUT', 'sell')],
    { power: null },
    { text: ['cash_supports'], refs: ['buyingPower'] },
  );
  assert.equal(result.status, 2, result.stdout);
  assert.match(text, /MODEL_RESPONSE_INVALID/);
});

test('ambiguous ranked holdings are deferred while the union can exceed a candle batch', async (t) => {
  const symbols = ['DUAL', ...Array.from({ length: 19 }, (_, i) => 'R' + i)];
  const rankings = {
    rankedAt: '2026-11-27T11:00:00Z',
    rankings: symbols.map((symbol, i) => ({
      symbol,
      rank: i + 1,
      currency: 'USD',
      tradingVolume: '10',
      tradingAmount: '100',
      price: { lastPrice: '10', basePrice: '10', changeRate: '0' },
    })),
  };
  const { model, calls, readEvents, result } = await report(t, [opinion('OUT', 'defer')], {
    rankings,
    holdings: {
      ...summary,
      items: [holding('DUAL'), holding('OUT'), holding('EXTRA'), holding('R0')],
    },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(model.listings.length, 21);
  assert.equal(
    model.listings.some((l) => l.symbol === 'DUAL'),
    false,
  );
  assert.equal(model.listings.find((l) => l.symbol === 'R0').rank, 2);
  assert.equal(model.listings.find((l) => l.symbol === 'OUT').rank, null);
  const batches = calls.filter(([cmd]) => cmd === 'candles-batch').map(([, ids]) => ids.split(','));
  assert.deepEqual(
    batches.map((b) => b.length),
    [20, 1],
  );
  assert.equal(new Set(batches.flat()).size, 21);
  assert.deepEqual(
    calls.filter(([cmd, id]) => cmd === 'stock' && id === 'DUAL'),
    [['stock', 'DUAL']],
  );
  const events = readEvents();
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].model, model);
  const { document } = events[1];
  assert.equal(typeof document, 'string');
  assert.ok([...document].length > 4096);
  assert.ok(document.includes('DUAL · 판단 보류 · IDENTITY_AMBIGUOUS'));
  assert.ok(document.includes('OUT · 판단 보류'));
});

test('a holding with an unknown type remains usable, while an invalid stock row defers review', async (t) => {
  const { model, text, result } = await report(t, [opinion('UNTYPED', 'hold')], {
    holdings: { ...summary, items: [holding('UNTYPED'), holding('INCOMPLETE')] },
  });
  assert.equal(result.status, 0, result.stdout);
  const listed = model.listings.find((l) => l.symbol === 'UNTYPED');
  assert.ok(listed);
  assert.equal(listed.securityType, null);
  assert.ok(listed.bars.length);
  assert.ok(text.includes('UNTYPED · 유지'));
  assert.equal(
    model.listings.some((listing) => listing.symbol === 'INCOMPLETE'),
    false,
  );
  assert.deepEqual(model.account.deferred, [
    { symbol: 'INCOMPLETE', reason: 'HOLDING_IDENTITY_UNCONFIRMED' },
  ]);
});

test('many matched holdings retain their evidence and final feedback in one document across reruns', async (t) => {
  const symbols = ['COMMON', ...Array.from({ length: 23 }, (_, i) => 'HELD' + i)];
  const items = symbols.map((symbol, i) => ({ ...holding(symbol), quantity: String(i + 1) }));
  const opinions = symbols.map((symbol) => ({
    symbol,
    action: 'hold',
    reason: ['bars_limited', 'position_risk'],
    refs: ['holding', 'bars', 'quote', 'earnings'].map((kind) => symbol + '.' + kind),
  }));
  const { model, result, rerun, readEvents } = await report(t, opinions, {
    holdings: { ...summary, items },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const again = rerun();
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(JSON.parse(again.stdout).status, 'previously_attempted');
  const events = readEvents();
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].model, model);
  const { document, name, chat } = events[1];
  assert.equal(chat, '123');
  assert.match(name, /2026-11-27.*\.txt$/);
  assert.ok([...document].length > 4096);

  assert.deepEqual(
    model.account.holdings.map(({ symbol, quantity }) => [symbol, quantity]).sort(),
    items.map(({ symbol, quantity }) => [symbol, quantity]).sort(),
  );
  assert.deepEqual(
    model.listings.map(({ symbol, rank }) => [symbol, rank]).sort(),
    [['COMMON', 1], ['NEW', 2], ...symbols.slice(1).map((symbol) => [symbol, null])].sort(),
  );
  const [reportText, feedbackText] = document.split('프로그램 사용 피드백');
  for (const symbol of symbols) {
    const block = reportText.split(symbol + ' · 유지\n')[1]?.split('\n\n')[0];
    assert.ok(block, symbol);
    for (const evidence of [
      '판단에 필요한 주간 일봉 범위를 모두 확보하지 못해 주봉 해석에 한계가 있습니다.',
      '기존 보유 규모와 손익 노출을 고려했습니다.',
      '토스 미국 보유 종목 · ' + symbol + ' · 조회 ',
      '토스 수정 일봉 · 판단 대상 주 일봉 1/15 확보 · 미확보 2026-11-02',
      '과거 페이지 없음 · 최근 2026-11-20',
      '토스 시세 · 10.50 USD · 원천 2026-11-27T11:30',
      'SEC 실적 일정 · 미확인 · SEC_CONTACT_UNCONFIGURED',
    ])
      assert.ok(block.includes(evidence), symbol + ' missing ' + evidence);
  }
  assert.match(feedbackText, /미국 거래대금 순위로 신규 검토 범위를 정했습니다\./);
  assert.match(feedbackText, /ranking · 토스 미국 1일 거래대금 순위 · 집계 2026-11-27T11:00/);
});
