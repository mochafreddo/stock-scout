import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { startTradingConsole } from '../scripts/trading-console.ts';
import * as trading from '../scripts/trading-order-owner.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import { executionFixture } from './trading-execution-fixture.mjs';

export async function setupControl(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'synthetic-control-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requests = [];
  const receiver = createServer(async (request, response) => {
    const body = await json(request);
    requests.push(body);
    if (request.url === '/cancel')
      response.end(JSON.stringify({ orderId: body.orderId, status: 'accepted' }));
    else response.end(JSON.stringify({ result: { orderId: body.side } }));
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  t.after(() => receiver[Symbol.asyncDispose]());
  const { plan, owner } = executionFixture(receiver.address().port);
  const { scope } = plan;
  const { accountId, strategyVersion } = scope;
  trading.initializeTradingOwner(directory, scope, simulateTradingRisk(scope, []).journal);
  const status = {
    accountId,
    strategyVersion,
    approvedStrategyVersion: strategyVersion,
    mode: 'paper',
    accountLabel: '모의 계좌',
    supervision: 'not_required',
    restrictions: [],
  };
  const observe = owner.refresh;
  const source = {
    directory,
    scope,
    now: () => owner.now(),
    snapshot: () => observe().snapshot,
    async cancel(request) {
      const response = await fetch(`http://127.0.0.1:${receiver.address().port}/cancel`, {
        method: 'POST',
        body: JSON.stringify(request),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      return response.json();
    },
  };
  const run = (snapshot = owner.refresh().snapshot) =>
    trading.runTradingOwner(directory, plan, snapshot, owner);
  async function open() {
    const passphrase = randomBytes(24).toString('hex');
    const server = await startTradingConsole({
      passphrase,
      approvedAccountId: accountId,
      readStatus: () => status,
      control: source,
    });
    t.after(() => server.listening && server[Symbol.asyncDispose]());
    const origin = `http://127.0.0.1:${server.address().port}`;
    const post = (path, form, cookie = '') =>
      fetch(origin + path, {
        method: 'POST',
        headers: { origin, cookie },
        redirect: 'manual',
        body: new URLSearchParams(form),
      });
    const login = async () => {
      const response = await post('/session', { password: passphrase });
      assert.equal(response.status, 303);
      return response.headers.get('set-cookie').split(';')[0];
    };
    const cookie = await login();
    const get = (path) => fetch(origin + path, { headers: { cookie } });
    const html = async () => (await get('/')).text();
    const read = async () => (await (await get('/status')).json()).control;
    const send = async (form, session = cookie) => (await post('/control', form, session)).status;
    const form = async (action) => controlForm(await html(), action);
    return { read, send, form, html, login, server, origin, passphrase };
  }
  return { open, owner, run, status, source, requests, port: receiver.address().port };
}

export function prepareCancellableBuy(source) {
  const snapshot = source.snapshot();
  const buy = snapshot.orders.data[1];
  buy.cancellable = true;
  buy.buyHold.remainingPrincipal = '160';
  source.snapshot = () => snapshot;
  return { snapshot, buy };
}

export function controlForm(page, action) {
  const fields = Array.from(page.matchAll(/<input type="hidden" name="(\w+)" value="([^"]+)"/g));
  return { ...Object.fromEntries(fields.map(([, key, value]) => [key, value])), action };
}
