import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { startTradingConsole } from '../scripts/trading-console.ts';
import { monitorTradingNotifications } from '../scripts/trading-notification-workflow.ts';
import { initializeTradingOwner, readTradingOwner } from '../scripts/trading-order-owner.ts';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';
import { runTradingOrderJob } from '../scripts/trading-transition.ts';
import { executionFixture } from './trading-execution-fixture.mjs';
import { qualify, strategy, transition } from './trading-supervision-fixture.mjs';

export const date = '2025-09-30';
export const at = (time) => `${date}T${time}Z`;

export function temporary(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'synthetic-recovery-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export function session(directory, port, now) {
  const { plan, owner } = executionFixture(port, now);
  plan.strategy = strategy;
  plan.scope.strategyVersion = strategy.version;
  const refresh = owner.refresh;
  owner.refresh = () => ({ ...refresh(), strategyVersion: strategy.version });
  const recipient = 'synthetic-inbox';
  const source = {
    directory,
    scope: plan.scope,
    now: () => owner.now(),
    snapshot: () => refresh().snapshot,
    cancel: () => assert.fail('unexpected cancellation'),
    notificationChannel: {
      port,
      recipient,
      approval: { port, recipient, mode: 'synthetic', kinds: ['daily', 'immediate'] },
    },
  };
  return { plan, owner, source };
}

export async function setup(t, supervision = false) {
  const orders = [];
  const notices = [];
  const inbox = { loseBuy: false, reply: (res) => res.writeHead(202).end() };
  const server = createServer(async (req, res) => {
    const body = await json(req);
    assert.equal(req.method, 'POST');
    if (req.url === '/notifications') {
      notices.push(body);
      return inbox.reply(res);
    }
    assert.equal(req.url, '/api/v1/orders');
    orders.push(body);
    if (inbox.loseBuy && body.side === 'BUY') return res.destroy();
    return res.end(JSON.stringify({ result: { orderId: body.side } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  const port = server.address().port;
  const directory = temporary(t);
  const { plan, owner, source } = session(directory, port);
  initializeTradingOwner(directory, plan.scope, simulateTradingRisk(plan.scope, []).journal, {
    notifications: true,
    supervision,
  });
  const report = { directory: temporary(t), retentionDays: 3 };
  const { slot, evidence } = await transition(source, report, date);
  return {
    directory,
    port,
    plan,
    owner,
    source,
    report,
    slot,
    evidence,
    orders,
    notices,
    inbox,
    state: () => readTradingOwner(directory, plan.scope),
    setTime: (time) => {
      owner.now = () => at(time);
    },
    run: (facts = evidence) => runTradingOrderJob(source, report, slot, facts, plan, owner),
  };
}

export function healthy(app, checked = '13:45:03', observed = '13:45:04') {
  return {
    ...app.evidence,
    observedAt: at(observed),
    runtime: { ...app.evidence.runtime, observedAt: at(observed) },
    investmentReport: { ...app.evidence.investmentReport, checkedAt: at(checked) },
    candidateAlert: { ...app.evidence.candidateAlert, checkedAt: at(checked) },
  };
}

export function approval(app, evidence, time = '13:45:05') {
  return {
    action: 'approve_transition_recovery',
    mode: 'synthetic',
    scope: structuredClone(app.source.scope),
    revision: app.state().control.revision,
    version: evidence.version,
    recipient: evidence.receipt.recipient,
    observedAt: evidence.observedAt,
    approvedAt: at(time),
  };
}

export async function supervised(t, app) {
  const { source, report, plan, owner } = app;
  const adjudicationDirectory = temporary(t);
  qualify(adjudicationDirectory, temporary(t), source.scope.accountId);
  await monitorTradingNotifications(source);
  const passphrase = randomBytes(20).toString('hex');
  const server = await startTradingConsole({
    passphrase,
    approvedAccountId: source.scope.accountId,
    readStatus: () => ({
      accountId: source.scope.accountId,
      accountLabel: '합성 계좌',
      strategyVersion: strategy.version,
      mode: 'paper',
      supervision: 'not_required',
      approvedStrategyVersion: null,
      restrictions: [],
    }),
    control: source,
    forwardReport: report,
    adjudicationDirectory,
    supervision: {
      evidence: app.evidence,
      slot: app.slot,
      buyCapUsdCents: '16008',
      sellListingIds: ['NYSE:E:US1234567890'],
    },
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  let cookie;
  function request(path, body) {
    return fetch(origin + path, {
      headers: { origin, ...(cookie && { cookie }) },
      redirect: 'manual',
      ...(body && { method: 'POST', body: new URLSearchParams(body) }),
    });
  }
  const login = await request('/session', { password: passphrase });
  assert.equal(login.status, 303);
  cookie = login.headers.get('set-cookie').split(';')[0];
  const review = await (await request('/adjudication')).text();
  assert.equal(
    (
      await request('/adjudication', {
        revision: review.match(/name="revision" value="([^"]+)"/)[1],
        action: 'adopt',
        version: strategy.version,
        reason: 'synthetic',
      })
    ).status,
    303,
  );
  async function send(path, action) {
    const page = await (await request('/')).text();
    const nonce = page.match(/name="nonce" value="([^"]+)"/)[1];
    const status = await (await request('/status')).json();
    return request(path, {
      nonce,
      revision: status.control.revision,
      action,
      ...(path === '/supervision' && { target: status.limited.target }),
    });
  }
  assert.equal((await send('/supervision', 'activate')).status, 303);
  const stream = await send('/supervision', 'start');
  assert.equal(stream.status, 200);
  return {
    run: () => server.runSupervisedOrders(plan, owner),
    stop: () => send('/control', 'stop'),
    stream,
  };
}
