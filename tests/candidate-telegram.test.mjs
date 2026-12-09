import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const alert = new URL('../scripts/candidate-alert.ts', import.meta.url);
const at = '2026-11-27T21:00:00+09:00';
const token = '123456:synthetic_secret';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'candidate-telegram-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  mkdirSync(state, { mode: 0o700 });
  const market = join(root, 'market.mjs');
  const mock = join(root, 'telegram.mjs');
  const log = join(root, 'requests');
  writeFileSync(log, '');
  writeFileSync(
    market,
    `
    import { dailyCandleItem } from ${JSON.stringify(new URL('./toss-cli-helper.mjs', import.meta.url).href)};
    const [command, date] = process.argv.slice(2);
    const today = { date };
    const scenario = process.env.MARKET;
    let data = [{today}], source = {provider:'tossinvest'}, omissions = [];
    if (command === 'sessions')
      Object.assign(source, {endpoint:'/api/v1/market-calendar/US', date});
    if (scenario === 'wrong-calendar') source.date = '2026-11-26';
    if (scenario === 'closed' || scenario === 'wrong-calendar') today.regularMarket = null;
    if (['empty','candidates','timestamp','shifted','wrong-ranking'].includes(scenario)) {
      if (command === 'sessions')
        today.regularMarket = {startTime:date+'T09:30:00-05:00', endTime:date+'T16:00:00-05:00'};
      if (command === 'rankings') {
        Object.assign(source, {endpoint:'/api/v1/rankings', type:'MARKET_TRADING_AMOUNT',
          duration:scenario === 'wrong-ranking' ? '1w' : '1d', count:'20', marketCountry:'US', aggregation:'US_market'});
        if (scenario === 'timestamp') {
          data = Array.from({length:20}, (_,i) => ({rank:i+1, symbol:'ETF'+i}));
          omissions = [{reason:'ranked_at_missing'}];
        } else if (scenario === 'shifted') {
          data = Array.from({length:20}, (_,i) => ({rank:i+2, symbol:i === 19 ? 'OUT' : 'ETF'+i}));
          source.rankedAt = '2026-11-27T11:50:00Z';
        } else if (scenario === 'empty') {
          data = [];
          source.rankedAt = null;
        } else {
          data = [{rank:1, symbol:'UP'}, {rank:2, symbol:'GAP'}, {rank:3, symbol:'HOLD'}];
          source.rankedAt = '2026-11-27T11:50:00Z';
          omissions = [{reason:'fewer_than_requested'}];
        }
      }
      if (command === 'stock') {
        source.endpoint = '/api/v1/stocks';
        data = [{ symbol:date, name:date, securityType:date.startsWith('ETF') ? 'ETF' : 'STOCK', market:'NYSE', isinCode:null, status:'ACTIVE' }];
      }
      if (command === 'candles-batch') {
        const bars = [];
        for (const [week, friday] of [6,13,20].entries()) {
          for (let d = friday - 4; d <= friday; d++) {
            const price = String((week+1)*10);
            bars.push({timestamp:'2026-11-'+String(d).padStart(2,'0')+'T00:00:00-05:00',
              openPrice:price, closePrice:price, lowPrice:price, highPrice:price, volume:'1',
              currency:process.env.CURRENCY ?? 'USD', completion:'unknown', inProgress:'unknown'});
          }
        }
        Object.assign(source, { endpoint: '/api/v1/candles', freshness: 'unknown' });
        bars.reverse();
        data = ['UP', 'GAP'].map((symbol) =>
          dailyCandleItem(symbol, '2026-11-20', '2026-11-27T11:54:00Z', {
            status:'success', data:symbol === 'UP' ? bars : bars.slice(1),
            omissions:[], page:{nextBefore:null},
          })
        );
        data.push(dailyCandleItem('HOLD', '2026-11-20', '2026-11-27T11:54:00Z', {
          status:'not_queried', reason:'REQUEST_LIMIT',
        }));
      }
    }
    if (scenario === 'closed' && command === 'sessions') omissions.push({field:'today.preMarket',reason:'session_unknown'});
    const partial = omissions.length > 0 || (command === 'candles-batch' && data.some(item => item.status === 'not_queried'));
    console.log(JSON.stringify({ version: 1, status: partial ? 'partial' : 'success', data, omissions, source, retrievedAt:'2026-11-27T11:55:00Z' }));
    process.exitCode = partial ? 2 : 0;
  `,
  );
  writeFileSync(
    mock,
    `
    import fs, { appendFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { createServer } from 'node:http';
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (new URL(url).hostname !== 'api.telegram.org') return new Response(null,{status:404});
      const mode = process.env.TELEGRAM_REPLY;
      if (mode === '421') {
        const server = createServer(async (req, res) => {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          appendFileSync(${JSON.stringify(log)}, JSON.stringify({method:req.method,body:JSON.parse(Buffer.concat(chunks).toString())})+'\\n');
          res.writeHead(421, {'content-type':'application/json'});
          res.end(JSON.stringify({ok:false,error_code:421,description:'misdirected'}));
        });
        await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
        try {
          const response = await nativeFetch('http://127.0.0.1:'+server.address().port+'/mock', options);
          return new Response(await response.text(),{status:response.status});
        } finally { server.close(); }
      }
      if (mode === 'before') process.kill(process.pid, 'SIGKILL');
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({
        target: String(url) === 'https://api.telegram.org/bot${token}/sendMessage',
        method: options.method, redirect: options.redirect, body: await new Response(options.body).json(),
      })+'\\n');
      if (mode === 'rejected') return Response.json({ok:false, error_code:403, description:'blocked ${token}'}, {status:403});
      if (mode === 'network') throw new Error('connection lost at '+url);
      if (mode === 'ambiguous') return Response.json({ok:true, result:{}});
      const response = Response.json({ ok: true, result: {
        message_id: 7, date: 1, chat: { type: 'private', id: 12345 }
      } });
      if (mode === 'after') {
        response.json = () => process.kill(process.pid, 'SIGKILL');
      }
      if (mode === 'disk') {
        const write = fs.writeFileSync;
        fs.writeFileSync = (...args) => { write(...args); throw new Error('injected write failure'); };
        syncBuiltinESMExports();
      }
      return response;
    };
  `,
  );
  function run(env = {}, flags = ['--at', at, '--send']) {
    const child = spawn(process.execPath, [alert.pathname, ...flags], {
      env: {
        PATH: process.env.PATH,
        NODE_OPTIONS: `--import=${mock}`,
        STOCK_SCOUT_MARKET_CLI: market,
        STOCK_SCOUT_ALERT_STATE_DIR: state,
        TELEGRAM_BOT_TOKEN: token,
        TELEGRAM_CHAT_ID: '12345',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return new Promise((resolve, reject) => {
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        try {
          assert.ok(!(stdout + stderr).includes(token), 'token must stay private');
          resolve({ code, signal, report: stdout ? JSON.parse(stdout) : null });
        } catch (error) {
          reject(error);
        }
      });
    });
  }
  return {
    run,
    state,
    requests: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),
  };
}

test('an explicit send posts one deferred report to the configured private chat and skips the next attempt', async (t) => {
  const f = fixture(t);
  assert.equal((await f.run({}, ['--at', at])).report.delivery, undefined);
  assert.deepEqual(f.requests(), []);
  const sent = await f.run();
  assert.equal(sent.report.delivery?.status, 'accepted');
  assert.equal(sent.code, 2);
  const [request] = f.requests();
  assert.equal(request.target, true);
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  assert.equal(request.body.chat_id, '12345');
  assert.match(request.body.text, /회차 평가 보류/);
  assert.match(request.body.text, /2026-11-27/);
  assert.equal(request.body.link_preview_options.is_disabled, true);
  const again = await f.run();
  assert.deepEqual(again.report.delivery, { status: 'accepted', previouslyAttempted: true });
  assert.equal(f.requests().length, 1);
});
test('explicit rejection and missing confirmations keep their outcome and never retry', async (t) => {
  for (const [mode, expected] of [
    ['rejected', 'rejected'],
    ['network', 'unknown'],
    ['ambiguous', 'unknown'],
  ]) {
    const f = fixture(t);
    const sent = await f.run({ TELEGRAM_REPLY: mode });
    assert.equal(sent.report.delivery.status, expected);
    assert.equal(sent.code, 1);
    assert.deepEqual((await f.run()).report.delivery, {
      status: expected,
      previouslyAttempted: true,
    });
    assert.equal(f.requests().length, 1);
  }
});

for (const scenario of ['wrong-ranking', 'wrong-calendar']) {
  test(`${scenario} sends a deferral and a rejected send takes exit-code priority`, async (t) => {
    for (const [reply, delivery, code] of [
      ['accepted', 'accepted', 2],
      ['rejected', 'rejected', 1],
    ]) {
      const f = fixture(t);
      const sent = await f.run({ MARKET: scenario, TELEGRAM_REPLY: reply });
      assert.deepEqual(
        [sent.report.status, sent.report.reason, sent.report.delivery.status, sent.code],
        ['deferred', 'CLI_RESULT_UNAVAILABLE', delivery, code],
      );
      assert.match(f.requests()[0].body.text, /회차 평가 보류/);
      const again = await f.run({ MARKET: scenario });
      assert.deepEqual(again.report.delivery, { status: delivery, previouslyAttempted: true });
      assert.equal(f.requests().length, 1);
    }
  });
}

test('concurrent manual and scheduled sends share one attempt for the New York date', async (t) => {
  const f = fixture(t);
  const results = await Promise.all([
    f.run(),
    f.run({}, ['--send', '--at', '2026-11-28T00:01:00+09:00']),
  ]);
  assert.equal(results.filter((r) => r.report.delivery.previouslyAttempted).length, 1);
  assert.equal(f.requests().length, 1);
  const tomorrow = await f.run({}, ['--send', '--at', '2026-11-28T21:00:00+09:00']);
  assert.equal(tomorrow.report.delivery.status, 'accepted');
  assert.equal(f.requests().length, 2);
});

test('a kill before dispatch or after provider acceptance leaves the claimed date unknown', async (t) => {
  for (const [mode, count] of [
    ['before', 0],
    ['after', 1],
  ]) {
    const f = fixture(t);
    const killed = await f.run({ TELEGRAM_REPLY: mode });
    assert.equal(killed.signal, 'SIGKILL');
    assert.equal(f.requests().length, count);
    assert.deepEqual((await f.run()).report.delivery, {
      status: 'unknown',
      previouslyAttempted: true,
    });
    assert.equal(f.requests().length, count);
  }
});

test('an explicit holiday, invalid destination or unavailable state never sends', async (t) => {
  const f = fixture(t);
  const closed = await f.run({ MARKET: 'closed' });
  assert.equal(closed.code, 0);
  assert.equal(closed.report.delivery.status, 'skipped');
  for (const bad of [
    { TELEGRAM_CHAT_ID: '-100123' },
    { TELEGRAM_CHAT_ID: '@channel' },
    { TELEGRAM_BOT_TOKEN: '12:bad/redirect' },
    { STOCK_SCOUT_ALERT_STATE_DIR: join(f.state, 'missing') },
  ]) {
    assert.equal((await f.run(bad)).code, 1);
  }
  assert.deepEqual(f.requests(), []);
  assert.equal((await f.run()).report.delivery.status, 'accepted');
});

test('private message distinguishes an empty evaluation from partial coverage and carries candidate evidence', async (t) => {
  const empty = fixture(t);
  const emptyReport = await empty.run({ MARKET: 'empty' });
  assert.equal(emptyReport.code, 0);
  assert.equal(emptyReport.report.delivery.status, 'accepted');
  const emptyText = empty.requests()[0].body.text;
  assert.match(emptyText, /통과 종목 없음/);
  assert.match(emptyText, /순위 집계 미확인/);
  assert.doesNotMatch(emptyText, /평가 보류/);

  const partial = fixture(t);
  const partialReport = await partial.run({ MARKET: 'candidates' });
  assert.equal(partialReport.report.candidates[0]?.symbol, 'UP');
  const text = partial.requests()[0].body.text;
  assert.equal(partialReport.code, 2);
  assert.match(text, /순위 자료 3\/20/);
  assert.match(text, /뉴욕 주봉 마감 거래일 2026-11-06 · 2026-11-13 · 2026-11-20/);
  assert.match(text, /UP 15\/15/);
  assert.match(text, /GAP 14\/15/);
  assert.match(text, /HOLD 0\/15/);
  assert.doesNotMatch(text, /순위 누락 항목/);
  for (const term of [
    'UP',
    '주봉',
    '10 → 20 → 30',
    '2026-11-06',
    '2026-11-20',
    '11:50:00Z',
    '11:54:00Z',
    '일부 평가 보류',
    '실적',
    '미확인',
  ])
    assert.ok(text.includes(term), term);
  assert.ok(text.length <= 4096);
});

test('a missing ranking timestamp keeps full ranking coverage visible', async (t) => {
  const f = fixture(t);
  await f.run({ MARKET: 'timestamp' });
  const text = f.requests()[0].body.text;
  assert.match(text, /순위 자료 20\/20/);
  assert.match(text, /순위 집계 미확인/);
  assert.doesNotMatch(text, /순위 누락|일부 평가 보류/);
});

test('a successful page of ranks 2 to 21 reports nineteen usable rows and partial coverage', async (t) => {
  const f = fixture(t);
  const { code, report } = await f.run({ MARKET: 'shifted' });
  assert.equal(report.evaluatedCount, 0);
  assert.deepEqual(report.candleCoverage, []);
  assert.deepEqual(report.held, []);
  const text = f.requests()[0].body.text;
  assert.deepEqual(
    [
      report.rankingUsableCount,
      code,
      text.includes('순위 자료 19/20'),
      text.includes('일부 평가 보류'),
    ],
    [19, 2, true, true],
  );
});

test('a long provider currency keeps the private candidate message within the Telegram limit', async (t) => {
  const f = fixture(t);
  await f.run({ MARKET: 'candidates', CURRENCY: 'USD'.repeat(1500) });
  const text = f.requests()[0].body.text;
  assert.match(text, /10 → 20 → 30 USD/);
  assert.match(text, /실적 발표 미확인/);
  assert.ok(text.length <= 4096);
});

test('a failed result write after Telegram acceptance remains unknown on restart', async (t) => {
  const f = fixture(t);
  const first = await f.run({ TELEGRAM_REPLY: 'disk' });
  assert.equal(first.report.delivery.status, 'unknown');
  assert.deepEqual((await f.run()).report.delivery, {
    status: 'unknown',
    previouslyAttempted: true,
  });
  assert.equal(f.requests().length, 1);
});

test('a misdirected HTTP response cannot replay the POST on the wire', async (t) => {
  const f = fixture(t);
  const result = await f.run({ TELEGRAM_REPLY: '421' });
  const text = `주봉 후보 · 2026-11-27\n보고 기준 ${at}\n회차 평가 보류 · SCHEDULE_UNKNOWN`;
  assert.deepEqual(f.requests(), [
    {
      method: 'POST',
      body: { chat_id: '12345', text, link_preview_options: { is_disabled: true } },
    },
  ]);
  assert.equal(result.report.delivery.status, 'rejected');
});
