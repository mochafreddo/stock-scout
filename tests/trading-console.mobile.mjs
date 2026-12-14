import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { monitorTradingControl } from '../scripts/trading-order-owner.ts';
import { openConsole } from './trading-console-fixture.mjs';
import { prepareCancellableBuy, setupControl } from './trading-control-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright-core');

async function login(t, app, width) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width, height: 700 },
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(5000);
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort(),
  );

  async function checkScreen(title, code) {
    const heading = page.getByRole('heading', { name: title, exact: true });
    await heading.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    const response = await page.request.get(`${app.origin}/status`);
    assert.equal(response.status(), code);
    return response.json();
  }

  async function tap(role, name) {
    const target = page.getByRole(role, { name, exact: true });
    await Promise.all([page.waitForEvent('load'), target.tap()]);
  }

  await page.goto(app.origin);
  await checkScreen('운용 현황 로그인', 401);
  await page.getByLabel('접속 암호').fill(app.passphrase);
  await tap('button', '로그인');
  return { page, checkScreen, tap };
}

for (const width of [320, 390]) {
  test(`mobile console at ${width}px follows the authenticated status`, async (t) => {
    let available = true;
    const app = await openConsole(t, () => (available ? app.state : null));
    const { page, checkScreen, tap } = await login(t, app, width);
    for (const [mode, title, supervision, connection] of [
      ['paper', '모의 운용', 'not_required', '대상 아님'],
      ['supervised', '제한적 실전', 'connected', '연결됨'],
      ['unattended', '무인 실전', 'unknown', '미확인'],
    ]) {
      if (mode !== 'paper') {
        Object.assign(app.state, { mode, supervision, strategyVersion: mode.repeat(6) });
        await tap('link', '새로고침');
      }
      const status = await checkScreen(title, 200);
      assert.equal(status.mode, mode);
      assert.equal(status.supervision, supervision);
      assert.equal(status.liveOrders, false);
      assert.equal(status.strategyVersion, app.state.strategyVersion);
      assert.equal(status.strategyApproved, mode === 'paper');
      assert.equal(status.accountLabel, app.state.accountLabel);
      assert.deepEqual(status.restrictions, app.state.restrictions);
      assert.deepEqual(await page.getByRole('term').allInnerTexts(), [
        '대상 계좌',
        '전략 버전',
        '전략 승인',
        '감독 연결',
      ]);
      assert.deepEqual(await page.getByRole('definition').allInnerTexts(), [
        status.accountLabel,
        status.strategyVersion,
        status.strategyApproved ? '승인됨' : '미승인',
        connection,
      ]);
      assert.deepEqual(await page.getByRole('listitem').allInnerTexts(), status.restrictions);
      assert.ok(await page.getByText('실주문 꺼짐').isVisible());
    }

    app.state.accountId = 'private-account-2';
    await tap('link', '새로고침');
    assert.deepEqual(await checkScreen('계좌 미승인', 403), { error: 'account_not_approved' });
    assert.ok(!(await page.locator('body').innerText()).includes(app.state.accountLabel));
    available = false;
    await tap('link', '다시 확인');
    assert.deepEqual(await checkScreen('상태 미확인', 503), { error: 'status_unknown' });
    await tap('button', '로그아웃');
    await checkScreen('운용 현황 로그인', 401);
  });

  test(`mobile stop at ${width}px keeps reservations until reconciliation and rejects stale resume`, async (t) => {
    const { open, run, source, requests } = await setupControl(t);
    await run();
    const { snapshot, buy } = prepareCancellableBuy(source);
    const app = await open();
    const { page, checkScreen, tap } = await login(t, app, width);
    await tap('button', '긴급 중지');
    const stopped = (await checkScreen('모의 운용', 200)).control;
    assert.deepEqual(stopped.reasons, ['emergency_stop']);
    assert.equal(stopped.orders[1].cancellation.status, 'accepted');
    assert.equal(stopped.orders[1].progress.reservedUsdCents, '16008');
    const progress = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: '주문 대조와 취소' }) });
    assert.match(await progress.innerText(), /매수.*취소 접수/);
    assert.match(await progress.innerText(), /예약 16008센트/);
    snapshot.orders.data.pop();
    await monitorTradingControl(source);
    const [conflict] = await Promise.all([
      page.waitForResponse(`${app.origin}/control`),
      tap('button', '수동 중지 해제 승인'),
    ]);
    assert.equal(conflict.status(), 409);
    await tap('link', '운용 현황');
    assert.deepEqual((await checkScreen('모의 운용', 200)).control.reasons, [
      'emergency_stop',
      'reconciliation_required',
    ]);
    await tap('button', '수동 중지 해제 승인');
    assert.deepEqual((await checkScreen('모의 운용', 200)).control.reasons, [
      'reconciliation_required',
    ]);
    assert.ok(await page.getByText('계좌 대조 필요', { exact: true }).isVisible());
    assert.match(await progress.innerText(), /예약 16008센트/);
    buy.status = 'CANCELED';
    buy.execution = { filledQuantity: '0', filledAmount: '0', commission: '0', tax: '0' };
    delete buy.buyHold;
    delete buy.cancellable;
    snapshot.orderDetails = [
      { ...snapshot.orders, source: { endpoint: '/api/v1/orders/BUY' }, data: buy },
    ];
    await monitorTradingControl(source);
    await tap('link', '새로고침');
    const reconciled = (await checkScreen('모의 운용', 200)).control;
    assert.deepEqual(reconciled.reasons, []);
    assert.equal(reconciled.orders[1].progress.reservedUsdCents, '0');
    const finalBuy = progress.getByRole('listitem').filter({ hasText: '매수' });
    assert.match(await finalBuy.innerText(), /매수 · CANCELED/);
    assert.match(await finalBuy.innerText(), /누적 체결 0주 · 예약 0센트/);
    assert.ok(await progress.getByText(source.now(), { exact: true }).isVisible());
    assert.deepEqual(requests.slice(2), [
      { accountId: source.scope.accountId, orderId: 'BUY', remainingPrincipal: '160' },
    ]);
  });
}
