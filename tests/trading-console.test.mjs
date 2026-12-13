import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { startTradingConsole } from '../scripts/trading-console.ts';

test('the standalone command refuses a missing or unusable passphrase before listening', () => {
  for (const input of ['', 'short', 'a'.repeat(257), `${'a'.repeat(20)}\nb`]) {
    const result = spawnSync(process.execPath, ['scripts/trading-console.ts'], {
      input,
      env: {},
      encoding: 'utf8',
      timeout: 3000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /접속 암호/);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  }
});

test('the standalone command serves a synthetic read-only console with a supplied passphrase', {
  timeout: 5000,
}, async (t) => {
  const passphrase = randomBytes(24).toString('hex');
  const child = spawn(process.execPath, ['scripts/trading-console.ts'], { env: {} });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  const lines = createInterface({ input: child.stdout });
  child.stdin.end(`${passphrase}\n`);
  const { value: origin } = await lines[Symbol.asyncIterator]().next();
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
  const signedIn = await fetch(`${origin}/session`, {
    method: 'POST',
    redirect: 'manual',
    headers: { origin },
    body: new URLSearchParams({ password: passphrase }),
  });
  assert.equal(signedIn.status, 303);
  const cookie = signedIn.headers.get('set-cookie').split(';')[0];
  const html = await (await fetch(origin, { headers: { cookie } })).text();
  assert.ok(html.includes('합성') && html.includes('모의 운용') && html.includes('실주문 꺼짐'));
  assert.ok(!html.includes(passphrase));
  const blocked = await fetch(`${origin}/orders`, { method: 'POST', headers: { origin, cookie } });
  assert.equal(blocked.status, 404);
});

async function openConsole(t, readStatus) {
  const passphrase = randomBytes(24).toString('hex');
  const state = {
    accountId: 'private-account-1',
    accountLabel: '모의 계좌 A',
    mode: 'paper',
    strategyVersion: 'swing-v7',
    approvedStrategyVersion: 'swing-v7',
    supervision: 'not_required',
    restrictions: ['추가 매수 중지'],
  };
  const server = await startTradingConsole({
    passphrase,
    approvedAccountId: state.accountId,
    readStatus: readStatus ?? (() => state),
  });
  t.after(() => server[Symbol.asyncDispose]());
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  const get = (path, cookie = '') => fetch(origin + path, { headers: { cookie } });
  const post = (path, password, source = origin, cookie = '') =>
    fetch(origin + path, {
      method: 'POST',
      redirect: 'manual',
      headers: { origin: source, cookie },
      body: new URLSearchParams({ password }),
    });
  return { get, post, state, passphrase };
}

test('anonymous visitors only see the mobile login form and cannot read status', async (t) => {
  const { get } = await openConsole(t);
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('cache-control'), /no-store/);
  const html = await page.text();
  assert.match(html, /<meta name="viewport" content="width=device-width/);
  assert.match(html, /<form method="post" action="\/session"/);
  assert.match(html, /type="password" name="password"/);
  assert.doesNotMatch(html, /swing-v7|계좌 A|추가 매수/);
  const denied = await get('/status', 'session=forged');
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { error: 'unauthenticated' });
});

async function login({ post, passphrase }) {
  const response = await post('/session', passphrase);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/');
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie.includes('HttpOnly') && cookie.includes('SameSite=Strict'));
  return cookie.split(';')[0];
}

test('a new login and explicit logout each invalidate the previous session', async (t) => {
  const app = await openConsole(t);
  const first = await login(app);
  const current = await login(app);
  assert.equal((await app.get('/status', first)).status, 401);
  const rejected = await app.post('/logout', '', 'https://other.invalid', current);
  assert.equal(rejected.status, 403);
  const html = await (await app.get('/', current)).text();
  assert.match(html, /<form method="post" action="\/logout"/);
  assert.equal((await app.post('/logout', '', undefined, current)).status, 303);
  assert.equal((await app.get('/status', current)).status, 401);
});

test('only a successful same-origin login unlocks the approved account status', async (t) => {
  const app = await openConsole(t);
  const { post, get, passphrase } = app;
  for (const response of [
    await post('/session', 'incorrect'),
    await post('/session', passphrase, 'https://other.invalid'),
  ]) {
    assert.ok([401, 403].includes(response.status));
    assert.equal(response.headers.has('set-cookie'), false);
    assert.doesNotMatch(await response.text(), /swing-v7|계좌 A/);
  }
  const cookie = await login(app);
  const response = await get('/status', cookie);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.deepEqual(await response.json(), {
    mode: 'paper',
    accountLabel: '모의 계좌 A',
    strategyVersion: 'swing-v7',
    strategyApproved: true,
    supervision: 'not_required',
    restrictions: ['추가 매수 중지'],
    liveOrders: false,
  });
});

test('at 15 minutes the server refuses the session on both surfaces even after recent use', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const app = await openConsole(t);
  const cookie = await login(app);
  t.mock.timers.tick(899999);
  assert.equal((await app.get('/status', cookie)).status, 200);
  t.mock.timers.tick(1);
  const denied = await app.get('/status', cookie);
  assert.equal(denied.status, 401);
  const page = await app.get('/', cookie);
  assert.doesNotMatch(await page.text(), /swing-v7|계좌 A/);
});

test('mobile view and API distinguish each mode, expired supervision and unapproved strategy', async (t) => {
  const app = await openConsole(t);
  const cookie = await login(app);
  for (const [mode, name, supervision, connection] of [
    ['paper', '모의 운용', 'not_required', '대상 아님'],
    ['supervised', '제한적 실전', 'connected', '연결됨'],
    ['supervised', '제한적 실전', 'expired', '만료'],
    ['unattended', '무인 실전', 'unknown', '미확인'],
  ]) {
    Object.assign(app.state, { mode, supervision, strategyVersion: 'breakout-v3' });
    const status = await (await app.get('/status', cookie)).json();
    assert.equal(status.mode, mode);
    assert.equal(status.supervision, supervision);
    assert.equal(status.strategyApproved, false);
    assert.equal(status.liveOrders, false);
    const page = await app.get('/', cookie);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const html = await page.text();
    assert.match(html, /<meta name="viewport" content="width=device-width/);
    for (const value of [
      name,
      connection,
      '모의 계좌 A',
      'breakout-v3',
      '미승인',
      '추가 매수 중지',
      '실주문 꺼짐',
    ]) {
      assert.ok(html.includes(value), value);
    }
    assert.doesNotMatch(html, /private-account-1|swing-v7/);
  }
});

test('an authenticated session cannot follow an alias to a different account', async (t) => {
  const app = await openConsole(t);
  const cookie = await login(app);
  assert.equal((await app.get('/', cookie)).status, 200);
  app.state.accountId = 'private-account-2';
  const page = await app.get('/', cookie);
  assert.equal(page.status, 403);
  const html = await page.text();
  assert.match(html, /계좌 미승인/);
  assert.doesNotMatch(html, /swing-v7|계좌 A|private-account|추가 매수/);
  const response = await app.get('/status', cookie);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'account_not_approved' });
});

test('a blank version never counts as an approved strategy and display text cannot inject markup', async (t) => {
  const app = await openConsole(t);
  const cookie = await login(app);
  app.state.strategyVersion = '';
  app.state.approvedStrategyVersion = '';
  app.state.restrictions = ['<form>재개</form>'];
  const status = await (await app.get('/status', cookie)).json();
  assert.equal(status.strategyApproved, false);
  const html = await (await app.get('/', cookie)).text();
  assert.match(html, /&lt;form&gt;재개&lt;\/form&gt;/);
  assert.doesNotMatch(html, /<form>재개/);
});

test('missing status and read errors show an unknown state without details', async (t) => {
  for (const read of [
    () => null,
    () => {
      throw new Error('private-account-1');
    },
  ]) {
    const app = await openConsole(t, read);
    const cookie = await login(app);
    const response = await app.get('/status', cookie);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'status_unknown' });
    const page = await app.get('/', cookie);
    assert.equal(page.status, 503);
    const html = await page.text();
    assert.match(html, /상태 미확인/);
    assert.doesNotMatch(html, /계좌 미승인|private-account|swing-v7/);
  }
});
