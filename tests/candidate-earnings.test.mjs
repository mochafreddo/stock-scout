import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const alert = new URL('../scripts/candidate-alert.ts', import.meta.url);
const index = 'https://www.sec.gov/files/company_tickers_exchange.json';
const identity = 'https://data.sec.gov/submissions/CIK0000000123.json';
const archive = 'https://www.sec.gov/Archives/edgar/data/123/';
const at = '2026-11-27T12:00:00Z';
const earlyClose = '2026-11-27T13:00:00-05:00';

function market(symbols, [command, target, ...options]) {
  const date = (day) => '2026-11-' + String(day).padStart(2, '0');
  let data;
  const source = { provider: 'tossinvest' };
  if (command === 'sessions') {
    Object.assign(source, { endpoint: '/api/v1/market-calendar/US', date: target });
    data = [
      {
        today: {
          date: target,
          regularMarket: {
            startTime: target + 'T09:30:00-05:00',
            endTime: target + (target === '2026-11-27' ? 'T13:00:00' : 'T16:00:00') + '-05:00',
          },
        },
      },
    ];
  } else if (command === 'rankings') {
    Object.assign(source, {
      endpoint: '/api/v1/rankings',
      type: 'MARKET_TRADING_AMOUNT',
      duration: '1d',
      count: '20',
      marketCountry: 'US',
      aggregation: 'US_market',
    });
    data = symbols.map((symbol, i) => ({ symbol, rank: i + 1 }));
  } else if (command === 'stock') {
    source.endpoint = '/api/v1/stocks';
    data = [
      {
        symbol: target,
        name: target,
        market: 'NYSE',
        status: 'ACTIVE',
        securityType: 'STOCK',
        isinCode: null,
      },
    ];
  } else if (command === 'candles-batch') {
    Object.assign(source, { endpoint: '/api/v1/candles', freshness: 'unknown' });
    const through = options.find((arg) => arg.startsWith('date=')).slice(5);
    const bars = [6, 13, 20, 27]
      .flatMap((friday, week) =>
        [4, 3, 2, 1, 0].map((offset) => ({
          timestamp: date(friday - offset) + 'T00:00:00-05:00',
          currency: 'USD',
          volume: '0',
          openPrice: '1',
          lowPrice: '1',
          highPrice: '4',
          closePrice: String(week + 1),
          completion: 'unknown',
          inProgress: 'unknown',
        })),
      )
      .filter(({ timestamp }) => timestamp.slice(0, 10) <= through)
      .reverse();
    data = symbols.map((symbol) =>
      dailyCandleItem(symbol, through, '2026-11-27T18:00:00Z', {
        status: 'success',
        data: bars,
        omissions: [],
        page: { nextBefore: null },
      }),
    );
  } else throw new Error('unexpected market command');
  console.log(
    JSON.stringify({
      version: 1,
      status: 'success',
      retrievedAt: '2026-11-27T18:00:00Z',
      source,
      omissions: [],
      data,
    }),
  );
}

function filing(i) {
  const accession = '0000000123-26-' + String(i + 1).padStart(6, '0');
  const base = archive + accession.replaceAll('-', '') + '/';
  return { accession, url: base + accession + '.txt', exhibit: base + 'results.htm' };
}

function sources(notices) {
  const recent = { form: [], accessionNumber: [], acceptanceDateTime: [] };
  const pages = {
    [index]: {
      fields: ['cik', 'name', 'ticker', 'exchange'],
      data: [
        [123, 'Example Industries', 'ONE', 'NYSE'],
        [456, 'Fourth Company', 'FOUR', 'NYSE'],
      ],
    },
    [identity]: {
      cik: '0000000123',
      name: 'Example Industries',
      tickers: ['ONE'],
      exchanges: ['NYSE'],
      filings: { recent },
    },
  };
  for (const [i, notice] of notices.entries()) {
    const f = filing(i);
    recent.form.push('8-K');
    recent.accessionNumber.push(f.accession);
    recent.acceptanceDateTime.push('2026-11-' + String(24 + i).padStart(2, '0') + 'T20:00:00.000Z');
    pages[f.url] =
      '<DOCUMENT>\n<TYPE>8-K\n<FILENAME>current.htm\n<TEXT><html>See exhibit.</html></TEXT>\n</DOCUMENT>\n<DOCUMENT>\n<TYPE>EX-99.1\n<FILENAME>results.htm\n<TEXT><html><body>' +
      notice +
      '</body></html></TEXT>\n</DOCUMENT>';
  }
  return pages;
}

function run(
  t,
  pages,
  { symbols = ['ONE'], reportAt = at, contact = 'Stock Scout test contact@example.invalid' } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'earnings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, 'market.mjs'),
    log = join(dir, 'requests.jsonl'),
    preload = join(dir, 'external.mjs');
  writeFileSync(log, '');
  writeFileSync(
    cli,
    `import { dailyCandleItem } from ${JSON.stringify(new URL('./toss-cli-helper.mjs', import.meta.url).href)};
    (${market})(${JSON.stringify(symbols)}, process.argv.slice(2));`,
  );
  writeFileSync(
    preload,
    `
    import { appendFileSync } from 'node:fs';
    const pages = ${JSON.stringify(pages)};
    globalThis.fetch = async (input, init) => {
      const url=String(input);
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({url,agent:new Headers(init?.headers).get('user-agent')})+'\\n');
      if (!Object.hasOwn(pages,url)) throw new Error('unexpected request');
      return new Response(typeof pages[url] === 'string' ? pages[url] : JSON.stringify(pages[url]));
    };
  `,
  );
  const child = spawnSync(
    process.execPath,
    ['--import', preload, alert.pathname, '--at', reportAt],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        STOCK_SCOUT_MARKET_CLI: cli,
        STOCK_SCOUT_SEC_USER_AGENT: contact,
      },
    },
  );
  assert.equal(child.status, 0, child.stderr);
  return {
    report: JSON.parse(child.stdout),
    calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),
  };
}

const release = 'Example Industries will release its third quarter 2026 financial results ';
const initial =
  release +
  'at 1:00 p.m. Eastern Time on Friday, November 27, 2026. The conference call begins at 2:00 p.m. Eastern Time.';
test('an EDGAR exhibit can establish a release alongside a title, call notice and company description', (t) => {
  const exhibit = [
    '<h1>Third Quarter Results Announcement</h1>',
    '<p>Example <strong>Industries</strong> will release its third quarter 2026 financial results at 1:00 p.m. Eastern Time on Friday, November 27, 2026.</p>',
    '<p>The conference call begins at 2:00 p.m. Eastern Time.</p>',
    '<p>About Example Industries</p><p>The company supplies equipment for manufacturers.</p>',
  ].join('\n');
  assert.equal(run(t, sources([exhibit])).report.candidates[0].earnings.status, 'inside');
  for (const qualified of [
    '<p>Subject to approval by the board.</p>' + exhibit,
    exhibit + '<p>This date is no longer valid.</p>',
  ])
    assert.equal(run(t, sources([qualified])).report.candidates[0].earnings.status, 'unknown');
});
test('a release must be an unconditional statement by the exact issuer and still valid', (t) => {
  const changed =
    'Example Industries has rescheduled the release of its third quarter 2026 financial results from 1:00 p.m. Eastern Time on Friday, November 27, 2026 to 2:00 p.m. Eastern Time on Friday, November 27, 2026.';
  for (const notices of [
    ['New ' + initial],
    [initial, 'New ' + changed],
    ['If the audit finishes, ' + initial],
    [initial.replace('2026. The conference', '2026, subject to board approval. The conference')],
    [initial + ' This date is no longer valid.'],
    [initial, 'This date is no longer valid.'],
    [initial, changed + ' This schedule is conditional on audit approval.'],
  ]) {
    assert.equal(
      run(t, sources(notices)).report.candidates[0].earnings.status,
      'unknown',
      notices.join(' '),
    );
  }
});
for (const qualification of [
  'The release is subject to board approval.',
  'The release has been cancelled.',
  'The scheduled release remains tentative.',
  'Management notes that the schedule is contingent upon board approval.',
]) {
  test('a separate release qualification leaves the timing unconfirmed: ' + qualification, (t) => {
    const notice = '<p>' + initial + '</p><p>' + qualification + '</p>';
    const earnings = run(t, sources([notice])).report.candidates[0].earnings;
    assert.deepEqual([earnings.status, earnings.reason], ['unknown', 'RELEASE_TIMING_UNCONFIRMED']);
  });
}
test('a verified issuer announcement at the actual early close is inside; only finalists enter discovery', (t) => {
  const { report, calls } = run(t, sources([initial]), {
    symbols: ['ONE', 'TWO', 'THREE', 'FOUR'],
  });
  assert.equal(report.nextRegularClose, earlyClose);
  assert.deepEqual(
    report.candidates.map((c) => [c.symbol, c.earnings?.status]),
    [
      ['ONE', 'inside'],
      ['TWO', 'unknown'],
      ['THREE', 'unknown'],
    ],
  );
  const earnings = report.candidates[0].earnings;
  assert.equal(Date.parse(earnings.when), Date.parse(earlyClose));
  assert.deepEqual(earnings.sources, [filing(0).exhibit]);
  assert.deepEqual(
    calls.map((c) => c.url),
    [index, identity, filing(0).url],
  );
  assert.ok(calls.every((c) => c.agent === 'Stock Scout test contact@example.invalid'));
  assert.deepEqual(run(t, {}, { symbols: [] }).calls, []);
});

test('an explicit replacement identifies the prior release; a later conflicting announcement alone cannot replace it', (t) => {
  const original = '1:00 p.m. Eastern Time on Friday, November 27, 2026';
  const replacement = '2:00 p.m. Eastern Time on Friday, November 27, 2026';
  const changed =
    'Example Industries has rescheduled the release of its third quarter 2026 financial results from ' +
    original +
    ' to ' +
    replacement +
    '.';
  const revised = run(t, sources([initial, changed])).report.candidates[0].earnings;
  assert.equal(revised.status, 'outside');
  assert.equal(Date.parse(revised.when), Date.parse('2026-11-27T19:00:00Z'));
  assert.deepEqual(revised.sources, [filing(0).exhibit, filing(1).exhibit]);
  const conflict = run(t, sources([initial, release + 'at ' + replacement + '.'])).report
    .candidates[0].earnings;
  assert.equal(conflict.reason, 'CONFLICTING_ANNOUNCEMENTS');
  assert.deepEqual(conflict.sources, [filing(0).exhibit, filing(1).exhibit]);
  const withdrawn = run(
    t,
    sources([
      initial,
      'Example Industries has postponed its third quarter 2026 financial results release until further notice.',
    ]),
  ).report.candidates[0].earnings;
  assert.equal(withdrawn.status, 'unknown');
  const cancelled = changed + ' The earnings release was subsequently cancelled.';
  assert.equal(
    run(t, sources([initial, cancelled])).report.candidates[0].earnings.status,
    'unknown',
  );
});

test('a later withdrawal supersedes only its stated period and release time', (t) => {
  const denial = release.replace('will release', 'will not release');
  const replacement = release + 'on December 2, 2026.';
  for (const [notice, next, status, when] of [
    [denial + 'on November 27, 2026.', [], 'unknown', null],
    [denial + 'at 1:00 p.m. Eastern Time on November 27, 2026.', [], 'unknown', null],
    [denial + 'at 2:00 p.m. Eastern Time on November 27, 2026.', [], 'inside', earlyClose],
    [denial.replace('third', 'fourth') + 'on November 27, 2026.', [], 'inside', earlyClose],
    [denial + 'on November 27, 2026.', [replacement], 'outside', '2026-12-02'],
  ]) {
    const result = run(t, sources([initial, notice, ...next])).report.candidates[0].earnings;
    assert.deepEqual([result.status, result.when], [status, when], notice);
    if (status !== 'inside') {
      const exhibits = [initial, notice, ...next].map((_, i) => filing(i).exhibit);
      assert.deepEqual(result.sources, exhibits);
    }
  }
});

for (const sameFiling of [true, false]) {
  test(`a withdrawal of the original date preserves its replacement (same filing: ${sameFiling})`, (t) => {
    const denial = release.replace('will release', 'will not release') + 'on November 27, 2026.';
    const when = '2026-12-02T14:00:00-05:00';
    const later = '2:00 p.m. Eastern Time on December 2, 2026';
    const change =
      'Example Industries has rescheduled the release of its third quarter 2026 financial results from 1:00 p.m. Eastern Time on November 27, 2026 to ' +
      later +
      '.';
    const notices = sameFiling
      ? [initial, '<p>' + denial + '</p><p>' + release + 'at ' + later + '.</p>']
      : [initial, change, denial];
    const event = run(t, sources(notices)).report.candidates[0].earnings;
    assert.deepEqual([event.status, event.when], ['outside', when]);
    assert.deepEqual(
      event.sources,
      notices.map((_, i) => filing(i).exhibit),
    );
  });
}

test('a calendar date is conclusive only if its whole range is on one side; missing session keeps the verified timing', (t) => {
  const partial = run(t, sources([release + 'on November 27, 2026.'])).report.candidates[0]
    .earnings;
  assert.deepEqual(
    [partial.status, partial.reason, partial.when],
    ['unknown', 'DATE_STRADDLES_WINDOW', '2026-11-27'],
  );
  const outside = run(t, sources([release + 'on December 2, 2026.'])).report.candidates[0].earnings;
  assert.deepEqual([outside.status, outside.when], ['outside', '2026-12-02']);
  const missing = run(t, sources([initial]), { reportAt: '2026-11-27T18:00:00Z' }).report;
  assert.equal(missing.nextRegularClose, null);
  assert.deepEqual(
    [missing.candidates[0].earnings.reason, Date.parse(missing.candidates[0].earnings.when)],
    ['MARKET_WINDOW_UNKNOWN', Date.parse(earlyClose)],
  );
});

test('unreadable disclosures, unrecognized updates and a prior release cannot confirm the upcoming schedule', (t) => {
  const prior = run(t, sources([release + 'on November 19, 2026.'])).report.candidates[0].earnings;
  assert.equal(prior.reason, 'NO_UPCOMING_RELEASE_CONFIRMED');
  const pages = sources([initial, 'Example Industries will publish earnings results next week.']);
  assert.equal(run(t, pages).report.candidates[0].earnings.status, 'unknown');
  pages[filing(1).url] = pages[filing(1).url].replace('results.htm', 'results.pdf');
  assert.equal(
    run(t, pages).report.candidates[0].earnings.reason,
    'SEC_FILING_COVERAGE_INCOMPLETE',
  );
  for (const sentence of [
    'Example Industries will hold a call about its third quarter 2026 financial results at 1:00 p.m. Eastern Time on Friday, November 27, 2026.',
    initial.replace('Example Industries', 'Different Company'),
    initial.replace('November 27', 'November 31'),
    initial.replace('Eastern Time', 'local time'),
  ])
    assert.equal(run(t, sources([sentence])).report.candidates[0].earnings.status, 'unknown');
});
