import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { openConsole } from './trading-console-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright-core');

for (const width of [320, 390]) {
  test(`mobile console at ${width}px follows the authenticated status`, async (t) => {
    let available = true;
    const app = await openConsole(t, () => (available ? app.state : null));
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
}
