import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pairContenders, waitForContenders } from './trading-sqlite-contention.mjs';

const script = new URL('../scripts/investment-report.ts', import.meta.url).pathname;
const at = '2026-11-28T01:00:00Z';
const evidence = '확인한 상장 정보만으로는 투자 판단이 어렵습니다.';
const feedback = '미국 거래대금 순위로 신규 검토 범위를 정했습니다.';

function marketFixture() {
  const [command, target] = process.argv.slice(2);
  if (command === 'rankings' && process.env.STOP_BEFORE === 'collection')
    process.kill(process.ppid, 'SIGKILL');
  const source = { provider: 'tossinvest' };
  let data = [];
  let status = 'success';
  if (command === 'sessions' && target >= '2026-11-27') {
    Object.assign(source, { date: target, endpoint: '/api/v1/market-calendar/US' });
    data = [
      {
        today: {
          date: target,
          regularMarket: {
            startTime: target + 'T09:30:00-05:00',
            endTime: target + 'T16:00:00-05:00',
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
      rankedAt: '2026-11-27T12:00:00Z',
    });
    data = Array.from({ length: Number(process.env.LISTING_COUNT) }, (_, i) => ({
      rank: i + 1,
      symbol: 'RPT' + (i + 1),
      currency: 'USD',
      tradingAmount: '42',
    }));
  } else if (command === 'stock') {
    source.endpoint = '/api/v1/stocks';
    data = [
      {
        name: 'Report stock',
        symbol: target,
        market: 'NYSE',
        securityType: 'STOCK',
        status: 'ACTIVE',
        isinCode: null,
      },
    ];
  } else {
    status = 'error';
    process.exitCode = 1;
  }
  console.log(
    JSON.stringify({
      version: 1,
      status,
      data,
      source,
      retrievedAt: '2026-11-27T12:00:00Z',
      omissions: [],
      ...(status === 'error' ? { error: { code: 'CLI_RESULT_UNAVAILABLE' } } : {}),
    }),
  );
}

async function fixture(t, { reply, listingCount = 1, secPages = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'investment-delivery-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  mkdirSync(state, { mode: 0o700 });
  const market = join(root, 'market.mjs');
  writeFileSync(market, '(' + marketFixture + ')();');
  const preload = join(root, 'http.mjs');
  writeFileSync(
    preload,
    `
    if (process.env.CONTEND) {
      const { synchronizeFirstOpen } = await import(${JSON.stringify(new URL('./trading-sqlite-contention.mjs', import.meta.url).href)});
      synchronizeFirstOpen();
    }
    if (process.env.STOP_BEFORE === 'delivery-record') {
      const {StatementSync} = await import('node:sqlite');
      const run = StatementSync.prototype.run;
      StatementSync.prototype.run = function(...args) {
        if (args[0] === 'delivery') process.kill(process.pid, 'SIGKILL');
        return run.apply(this, args);
      };
    }
    const original = globalThis.fetch;
    const secPages = ${JSON.stringify(secPages)};
    globalThis.fetch = (url, init) => {
      if (Object.hasOwn(secPages, url)) return new Response(secPages[url]);
      const { hostname, pathname } = new URL(url);
      if (!['api.openai.com', 'api.telegram.org'].includes(hostname)) throw Error('unexpected HTTP');
      if (process.env.STOP_BEFORE === pathname.split('/').at(-1)) process.kill(process.pid, 'SIGKILL');
      return original(process.env.LOOPBACK + pathname, init);
    };
  `,
  );
  const events = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = Buffer.concat(chunks);
    const method = req.url.split('/').at(-1);
    const event = { method, verb: req.method, path: req.url };
    if (method === 'sendDocument') {
      const form = await new Response(body, { headers: req.headers }).formData();
      const file = form.get('document');
      Object.assign(event, {
        chat: form.get('chat_id'),
        name: file.name,
        bytes: Buffer.from(await file.arrayBuffer()),
      });
    } else if (method === 'sendMessage') event.message = JSON.parse(body.toString());
    events.push(event);
    if (reply && (await reply(method, res))) return;
    const opinion = {
      opinions: Array.from({ length: listingCount }, (_, i) => {
        const symbol = 'RPT' + (i + 1);
        return {
          symbol,
          action: 'defer',
          refs: ['identity', 'bars', 'quote', 'earnings'].map((kind) => symbol + '.' + kind),
          reason: ['identity_limited', 'bars_limited', 'quote_limited', 'earnings_unknown'],
        };
      }),
      feedback: { refs: ['ranking'], text: ['ranking_scope'] },
    };
    const value =
      method === 'responses'
        ? {
            status: 'completed',
            output: [
              {
                type: 'message',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: JSON.stringify(opinion) }],
              },
            ],
          }
        : { ok: true, result: { message_id: 7, chat: { type: 'private', id: 123 } } };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  function start(time = at, options = {}) {
    const child = spawn(process.execPath, [script, '--send', '--at', time], {
      stdio: options.CONTEND ? ['ignore', 'pipe', 'pipe', 'pipe'] : 'pipe',
      timeout: options.CONTEND ? 15000 : undefined,
      env: {
        PATH: process.env.PATH,
        NODE_OPTIONS: '--import=' + preload,
        LISTING_COUNT: String(listingCount),
        LOOPBACK: 'http://127.0.0.1:' + server.address().port,
        STOCK_SCOUT_ALERT_STATE_DIR: state,
        STOCK_SCOUT_MARKET_CLI: market,
        TOSS_STATE_DIR: root,
        OPENAI_MODEL: 'test-model',
        OPENAI_API_KEY: 'dummy-model-key',
        TELEGRAM_BOT_TOKEN: '123:dummy',
        TELEGRAM_CHAT_ID: '123',
        ...options,
      },
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    });
    return { child, done };
  }
  return { start, events, state };
}

test('the delivered report cites the original release and the date-only withdrawal', async (t) => {
  const accessions = ['0000000123-26-000001', '0000000123-26-000002'];
  const secPages = {
    'https://www.sec.gov/files/company_tickers_exchange.json': JSON.stringify({
      fields: ['cik', 'ticker', 'exchange'],
      data: [[123, 'RPT1', 'NYSE']],
    }),
    'https://data.sec.gov/submissions/CIK0000000123.json': JSON.stringify({
      cik: '0000000123',
      name: 'Report stock',
      tickers: ['RPT1'],
      exchanges: ['NYSE'],
      filings: {
        recent: {
          form: ['8-K', '8-K'],
          accessionNumber: accessions,
          acceptanceDateTime: ['2026-11-24T20:00:00Z', '2026-11-25T20:00:00Z'],
        },
      },
    }),
  };
  const exhibits = accessions.map((accession, i) => {
    const base = `https://www.sec.gov/Archives/edgar/data/123/${accession.replaceAll('-', '')}/`;
    const timing = i ? 'on December 2, 2026' : 'at 1:00 p.m. Eastern Time on December 2, 2026';
    const notice = `Report stock will ${i ? 'not ' : ''}release its third quarter 2026 financial results ${timing}.`;
    secPages[base + accession + '.txt'] =
      '<DOCUMENT>\n<TYPE>EX-99.1\n<FILENAME>results.htm\n<TEXT>' + notice + '</TEXT>\n</DOCUMENT>';
    return base + 'results.htm';
  });
  const f = await fixture(t, { secPages });
  const contact = { STOCK_SCOUT_SEC_USER_AGENT: 'Test contact@example.invalid' };
  const out = await f.start(at, contact).done;
  assert.equal(out.code, 0, out.stdout + out.stderr);
  const text = f.events.at(-1).message.text;
  assert.match(text, /SEC 실적 일정 · 미확인/);
  for (const url of exhibits) assert.ok(text.includes(url));
});

test('a long investment report arrives as one complete UTF-8 document', async (t) => {
  const f = await fixture(t, { listingCount: 20 });
  const out = await f.start().done;
  assert.equal(out.code, 0, out.stdout + out.stderr);
  assert.deepEqual(
    f.events.map((e) => e.method),
    ['responses', 'sendDocument'],
  );
  const [, doc] = f.events;
  assert.deepEqual([doc.verb, doc.path, doc.chat], ['POST', '/bot123:dummy/sendDocument', '123']);
  assert.match(doc.name, /2026-11-27.*\.txt$/);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(doc.bytes);
  for (let i = 1; i <= 20; i++) assert.ok(text.includes('RPT' + i + ' · 판단 보류'));
  assert.ok(text.includes(evidence));
  assert.ok(text.indexOf(feedback) > text.indexOf(evidence));
  const persisted = readdirSync(f.state)
    .map((name) => readFileSync(join(f.state, name)).toString())
    .join('');
  for (const secret of [evidence, feedback, 'dummy-model-key', '123:dummy', 'Report stock'])
    assert.ok(!(out.stdout + out.stderr + persisted).includes(secret));
});

test('the running owner keeps its delivery across overlapping --send calls for one New York date', async (t) => {
  const firstModel = Promise.withResolvers();
  const release = Promise.withResolvers();
  let held = false;
  const f = await fixture(t, {
    reply: async (method) => {
      if (method === 'responses' && !held) {
        held = true;
        firstModel.resolve();
        await release.promise;
      }
    },
  });
  writeFileSync(join(f.state, '2026-11-27.attempt'), 'accepted', { mode: 0o600 });
  const owner = f.start();
  try {
    await Promise.race([
      firstModel.promise,
      owner.done.then((out) => {
        throw Error(out.stdout + out.stderr);
      }),
    ]);
    const duplicate = await f.start('2026-11-27T21:00:00Z').done;
    assert.deepEqual(
      f.events.map((e) => e.method),
      ['responses'],
    );
    assert.equal(JSON.parse(duplicate.stdout).status, 'in_progress');
  } finally {
    release.resolve();
  }
  const out = await owner.done;
  assert.equal(out.code, 0, out.stdout + out.stderr);
  assert.equal(readFileSync(join(f.state, '2026-11-27.attempt'), 'utf8'), 'accepted');
  const repeated = await f.start().done;
  assert.equal(JSON.parse(repeated.stdout).delivery, 'accepted');
  assert.deepEqual(
    f.events.map((e) => e.method),
    ['responses', 'sendMessage'],
  );
  const next = await f.start('2026-11-30T12:00:00Z').done;
  assert.equal(next.code, 0, next.stdout + next.stderr);
  assert.deepEqual(
    f.events.map((e) => e.method),
    ['responses', 'sendMessage', 'responses', 'sendMessage'],
  );
});

test('simultaneous first opens deliver one report and a restart does not repeat it', async (t) => {
  const f = await fixture(t);
  const pair = pairContenders(t);
  const attempts = Array.from({ length: 2 }, () => {
    const attempt = f.start(at, { CONTEND: '1' });
    pair(attempt.child);
    return attempt;
  });
  const results = await waitForContenders(attempts);
  const outcomes = results.map(({ code, stdout, stderr }) => {
    assert.equal(code, 0, stdout + stderr);
    const result = JSON.parse(stdout);
    return result.delivery ?? result.status;
  });
  assert.deepEqual(outcomes.sort(), ['accepted', 'in_progress']);
  assert.deepEqual(
    f.events.map((event) => event.method),
    ['responses', 'sendMessage'],
  );
  const repeated = await f.start().done;
  assert.equal(repeated.code, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).delivery, 'accepted');
  assert.deepEqual(
    f.events.map((event) => event.method),
    ['responses', 'sendMessage'],
  );
});

test('an interruption in collection leaves both effects available', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.start(at, { STOP_BEFORE: 'collection' }).done).signal, 'SIGKILL');
  assert.deepEqual(f.events, []);
  assert.equal((await f.start().done).code, 0);
  assert.deepEqual(
    f.events.map((e) => e.method),
    ['responses', 'sendMessage'],
  );
});

for (const point of ['before', 'after']) {
  test(`a crash ${point} the model HTTP request leaves an unknown attempt and one deferred delivery`, async (t) => {
    let owner;
    const f = await fixture(t, {
      reply(method) {
        if (point === 'after' && owner && method === 'responses') {
          owner.child.kill('SIGKILL');
          return true;
        }
      },
    });
    owner = f.start(at, point === 'before' ? { STOP_BEFORE: 'responses' } : {});
    assert.equal((await owner.done).signal, 'SIGKILL');
    owner = null;
    const rerun = await f.start().done;
    assert.equal(rerun.code, 2, rerun.stdout + rerun.stderr);
    assert.equal(JSON.parse(rerun.stdout).reason, 'MODEL_OUTCOME_UNKNOWN');
    assert.match(f.events.at(-1).message.text, /분석 보류/);
    assert.equal((await f.start().done).code, 0);
    assert.deepEqual(
      f.events.map((e) => e.method),
      point === 'before' ? ['sendMessage'] : ['responses', 'sendMessage'],
    );
  });
}

for (const point of ['before', 'after']) {
  test(`a crash ${point} the Telegram request never reopens either attempt`, async (t) => {
    let owner;
    const f = await fixture(t, {
      reply(method) {
        if (point === 'after' && owner && method === 'sendMessage') {
          owner.child.kill('SIGKILL');
          return true;
        }
      },
    });
    owner = f.start(at, point === 'before' ? { STOP_BEFORE: 'sendMessage' } : {});
    assert.equal((await owner.done).signal, 'SIGKILL');
    owner = null;
    const rerun = await f.start().done;
    assert.equal(rerun.code, 1);
    assert.deepEqual(JSON.parse(rerun.stdout), {
      tradeDate: '2026-11-27',
      status: 'previously_attempted',
      model: 'completed',
      delivery: 'unknown',
    });
    assert.deepEqual(
      f.events.map((e) => e.method),
      point === 'before' ? ['responses'] : ['responses', 'sendMessage'],
    );
  });
}

for (const status of [307, 421]) {
  for (const target of ['responses', 'sendMessage', 'sendDocument']) {
    test(`HTTP ${status} does not replay or redirect ${target}`, async (t) => {
      const f = await fixture(t, {
        listingCount: target === 'sendDocument' ? 20 : 1,
        reply(method, res) {
          if (method !== target) return;
          res
            .writeHead(status, { location: '/redirect-target', 'content-type': 'application/json' })
            .end('{}');
          return true;
        },
      });
      const out = await f.start().done;
      assert.equal(out.code, target === 'responses' ? 2 : 1, out.stdout + out.stderr);
      await f.start().done;
      assert.deepEqual(
        f.events.map((e) => e.method),
        ['responses', target === 'responses' ? 'sendMessage' : target],
      );
    });
  }
}

test('a confirmed model result lost before the delivery attempt sends one distinct deferral', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.start(at, { STOP_BEFORE: 'delivery-record' }).done).signal, 'SIGKILL');
  assert.deepEqual(
    f.events.map((e) => e.method),
    ['responses'],
  );
  const rerun = await f.start().done;
  assert.equal(rerun.code, 2, rerun.stdout + rerun.stderr);
  assert.equal(JSON.parse(rerun.stdout).reason, 'MODEL_REPORT_UNAVAILABLE');
  await f.start().done;
  assert.deepEqual(
    f.events.map((e) => e.method),
    ['responses', 'sendMessage'],
  );
});

test('4096 plain-text characters fit and one more preserves the same report as a file', async (t) => {
  const short = await fixture(t);
  assert.equal((await short.start().done).code, 0);
  const original = short.events[1].message.text;
  const exactTime = at.replace('Z', '.' + '0'.repeat(4095 - [...original].length) + 'Z');
  const exact = await fixture(t);
  assert.equal((await exact.start(exactTime).done).code, 0);
  const message = exact.events[1].message;
  assert.equal([...message.text].length, 4096);
  assert.equal(message.text, original.replace(at, exactTime));
  assert.equal(message.parse_mode, undefined);
  const longerTime = exactTime.replace('Z', '0Z');
  const longer = await fixture(t);
  assert.equal((await longer.start(longerTime).done).code, 0);
  assert.deepEqual(
    longer.events.map((e) => e.method),
    ['responses', 'sendDocument'],
  );
  assert.deepEqual(longer.events[1].bytes, Buffer.from(original.replace(at, longerTime)));
});

test('unavailable private report state stops execution before either external request', async (t) => {
  const f = await fixture(t);
  chmodSync(f.state, 0o755);
  const out = await f.start().done;
  assert.equal(out.code, 1);
  assert.equal(JSON.parse(out.stdout).status, 'error');
  assert.deepEqual(f.events, []);
  assert.deepEqual(readdirSync(f.state), []);
});
