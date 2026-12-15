import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { connect } from 'node:tls';
import {
  decisionDigest,
  readTradingForward,
  runTradingForwardDay,
} from '../scripts/trading-forward.ts';
import { controlForm, setupControl } from './trading-control-fixture.mjs';
import { phoneAddress, phoneBridge, phoneDrill, reportDrill } from './trading-phone.mjs';
import {
  dates,
  day,
  openReport,
  reportPhone,
  start,
  strategies,
} from './trading-report-fixture.mjs';

test('phone drill blocks orders and keeps the reservation across stale and approved resume', async (t) => {
  const fixture = await setupControl(t);
  const drill = phoneDrill(fixture);
  await drill.next();
  const app = await fixture.open();
  assert.equal(await app.send(await app.form('stop')), 303);
  const stale = await app.form('resume');
  assert.equal((await app.read()).orders[1].cancellation.status, 'accepted');
  await drill.next();
  assert.equal(await app.send(stale), 409);
  assert.deepEqual((await app.read()).reasons, ['emergency_stop', 'reconciliation_required']);
  assert.equal(await app.send(await app.form('resume')), 303);
  const held = await app.read();
  assert.deepEqual(held.reasons, ['reconciliation_required']);
  assert.equal(held.orders[1].progress.reservedUsdCents, '16008');
  await drill.next();
  const final = await app.read();
  assert.deepEqual(final.reasons, []);
  assert.equal(final.orders[1].progress.reservedUsdCents, '0');
  assert.deepEqual(
    final.history.map((row) => row.action),
    ['stop', 'resume'],
  );
  assert.deepEqual(fixture.requests.slice(2), [
    { accountId: fixture.source.scope.accountId, orderId: 'BUY', remainingPrincipal: '160' },
  ]);
});

test('phone bridge restricts peer, Host and Origin before forwarding authenticated requests', async (t) => {
  const fixture = await setupControl(t);
  const app = await fixture.open();
  const events = [];
  const report = (message) => events.push(message);
  const denied = await phoneBridge(t, app.server, '127.0.0.1', '127.0.0.2', report, 0);
  assert.equal((await fetch(denied)).status, 403);
  assert.deepEqual(events, ['허용 기기 주소 불일치']);
  const url = await phoneBridge(t, app.server, '127.0.0.1', '127.0.0.1', report, 0);
  const wrongHost = await new Promise((resolve, reject) => {
    request(url, { headers: { host: 'example.invalid' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
      .on('error', reject)
      .end();
  });
  assert.equal(wrongHost, 403);
  assert.ok(events.includes('접속 주소 또는 포트 불일치'));
  const login = (origin) =>
    fetch(`${url}/session`, {
      method: 'POST',
      headers: { origin },
      body: new URLSearchParams({ password: app.passphrase }),
      redirect: 'manual',
    });
  assert.equal((await login('http://example.invalid')).status, 403);
  assert.equal((await fetch(`${url}/status`)).status, 401);
  const response = await login(url);
  assert.equal(response.status, 303);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const get = (path) => fetch(url + path, { headers: { cookie } });
  const page = await (await get('/')).text();
  const form = new URLSearchParams(controlForm(page, 'stop'));
  const post = (path) =>
    fetch(url + path, {
      method: 'POST',
      headers: { origin: url, cookie },
      body: form,
      redirect: 'manual',
    });
  assert.equal((await get('/reports')).status, 404);
  assert.equal((await post('/control')).status, 303);
  assert.deepEqual((await (await get('/status')).json()).control.reasons, ['emergency_stop']);
  assert.equal((await post('/logout')).status, 303);
  assert.equal((await get('/status')).status, 401);
});

test('only a connected Tailscale Mac and the selected online iOS peer can start the drill', async () => {
  const phone = '100.64.0.2';
  const peer = { Online: true, OS: 'iOS', TailscaleIPs: [phone] };
  const status = {
    BackendState: 'Running',
    Self: { TailscaleIPs: ['100.64.0.1'] },
    Peer: { peer },
  };
  assert.equal(phoneAddress(status, phone), '100.64.0.1');
  assert.throws(() => phoneAddress(status, '100.64.0.3'));
  assert.throws(() => phoneAddress({ ...status, BackendState: 'Stopped' }, phone));
  assert.throws(() => phoneAddress({ ...status, Self: { TailscaleIPs: ['::1'] } }, phone));
  for (const change of [{ Online: false }, { OS: 'macOS' }]) {
    assert.throws(() => phoneAddress({ ...status, Peer: { peer: { ...peer, ...change } } }, phone));
  }
});

test('phone diagnostics distinguish TLS from HTTP without exposing request data', {
  timeout: 5000,
}, async (t) => {
  const app = await (await setupControl(t)).open();
  const events = [];
  const url = await phoneBridge(
    t,
    app.server,
    '127.0.0.1',
    '127.0.0.1',
    (message) => events.push(message),
    0,
  );
  await new Promise((resolve, reject) => {
    const client = connect({ host: '127.0.0.1', port: Number(new URL(url).port) });
    client.once('secureConnect', () => reject(new Error('Unexpected TLS session')));
    client.once('error', resolve);
  });
  assert.deepEqual(events, ['TCP 연결 도착', 'TLS 연결 시도 감지 (HTTPS 가능성)']);
  events.length = 0;
  const reply = await fetch(url, { headers: { cookie: 'test=private-marker' } });
  await reply.text();
  assert.deepEqual(events, ['TCP 연결 도착', 'HTTP 요청 도착', 'HTTP 응답 200']);
  const denied = await fetch(`${url}/session`, {
    method: 'POST',
    headers: { origin: 'http://example.invalid' },
    body: 'private-marker',
  });
  assert.equal(denied.status, 403);
  assert.deepEqual(events.slice(-3), ['HTTP 요청 도착', '요청 출처 불일치', 'HTTP 응답 403']);
});

test('phone bridge fails on the requested port instead of exposing a fallback port', async (t) => {
  const app = await (await setupControl(t)).open();
  await assert.rejects(
    phoneBridge(t, app.server, '127.0.0.1', '127.0.0.1', () => {}, app.server.address().port),
    { code: 'EADDRINUSE' },
  );
});

async function loginReports(origin, passphrase) {
  const login = await fetch(`${origin}/session`, {
    method: 'POST',
    headers: { origin },
    body: new URLSearchParams({ password: passphrase }),
    redirect: 'manual',
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  return (path, method = 'GET') => fetch(origin + path, { method, headers: { origin, cookie } });
}

test('phone reports show only authenticated daily, monthly and quarterly evidence until session expiry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2025-10-01T15:00:00Z') });
  const { server, primary, other, passphrase } = await reportPhone(t);
  const before = readTradingForward(primary.directory);
  const origin = await phoneBridge(t, server, '127.0.0.1', '127.0.0.1', () => {}, 0, 'reports');
  const get = await loginReports(origin, passphrase);
  const detail = '/reports/2025-09-26';
  const list = await (await get('/reports')).text();
  assert.ok(list.includes(primary.scope.strategyVersion) && list.includes('모의 계좌 A'));
  assert.ok(list.includes(detail) && list.includes('2025-09') && list.includes('0.00%'));
  assert.match(list, /2025-Q3[\s\S]*원화 수익률 차 5\.00%p/);
  assert.match(await (await get(detail)).text(), /1,000,000원/);
  const data = await (await get('/reports.json')).json();
  assert.equal(data.days[0].status, 'no_signal');
  assert.equal(data.months[0].performance.returnBps, 0);
  assert.equal(data.quarters[0].alternatives[0].returnDifferenceBps, 500);
  assert.equal((await get(`${detail}?extra`)).status, 404);
  assert.equal((await get('/control', 'POST')).status, 404);
  t.mock.timers.tick(900000);
  for (const path of ['/reports', detail]) {
    const html = await (await get(path)).text();
    assert.match(html, /운용 현황 로그인/);
    assert.doesNotMatch(html, /1,000,000원|2025-Q3/);
  }
  assert.equal((await get('/reports.json')).status, 401);

  const reopen = await loginReports(origin, passphrase);
  assert.equal((await reopen(detail)).status, 200);
  const drill = reportDrill({ primary, other });
  await drill.next();
  await drill.next();
  const saved = readTradingForward(primary.directory);
  assert.deepEqual(saved.journal, before.journal);
  assert.equal(saved.days[0].decisionsDigest, decisionDigest(before.days[0].decisions));
  assert.equal((await reopen(detail)).status, 404);
  assert.doesNotMatch(await (await reopen('/reports')).text(), /2025-09-26/);
  assert.deepEqual((await (await reopen('/reports.json')).json()).days, []);
});

test('a new session removes old report details while preserving the loss stop and review evidence', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2025-09-26T14:00:00Z') });
  const { directory, plan, scope } = start(t, strategies[2], { reportRetentionDays: 1 });
  const loss = day(dates[0]);
  loss.valuation.krwPerUsdHundredths = '70000';
  runTradingForwardDay(directory, plan, loss);
  const before = readTradingForward(directory);
  const app = await openReport(t, directory, scope);
  const origin = await phoneBridge(t, app.server, '127.0.0.1', '127.0.0.1', () => {}, 0, 'reports');
  const get = await loginReports(origin, app.passphrase);
  const path = '/reports/2025-09-26';
  assert.match(await (await get(path)).text(), /700,000원/);
  const rebound = runTradingForwardDay(directory, plan, day(dates[1]));
  assert.equal(rebound.risk.stage, 30);
  const saved = readTradingForward(directory);
  assert.deepEqual(saved.journal.entries[0], before.journal.entries[0]);
  assert.equal(saved.days[0].risk.measuredStage, 30);
  assert.match(saved.days[0].digest, /^[0-9a-f]{64}$/);
  assert.equal(saved.days[0].decisionsDigest, decisionDigest(before.days[0].decisions));
  assert.equal((await get(path)).status, 404);
  assert.doesNotMatch(await (await get('/reports')).text(), /2025-09-26/);
  assert.deepEqual((await (await get('/reports.json')).json()).days, []);
});
