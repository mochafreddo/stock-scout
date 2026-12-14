import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  monitorTradingNotifications,
  recoverTradingNotifications,
} from '../scripts/trading-notification-workflow.ts';
import {
  recordTradingFailure,
  recordTradingNotificationOutage,
  recoverTradingControl,
} from '../scripts/trading-order-owner.ts';
import { recoverTradingTransition } from '../scripts/trading-recovery.ts';
import { assessTradingRetirement } from '../scripts/trading-recovery-retirement.ts';
import { runTradingReportJob } from '../scripts/trading-transition.ts';

import { approval, at, healthy, setup, supervised } from './trading-recovery-fixture.mjs';

test('restoring configuration leaves orders held until current explicit approval and fresh reconciliation', async (t) => {
  const app = await setup(t);
  const { source, report, orders, state } = app;
  assert.equal((await app.run({ ...app.evidence, mac: 'active' }))[0].reason, 'transition');
  app.setTime('13:45:06');
  const evidence = healthy(app);
  assert.equal((await app.run(evidence))[0].reason, 'transition');
  assert.deepEqual(orders, []);
  const held = await recoverTradingTransition(source, report, evidence);
  assert.equal(held.outcome, 'held');
  assert.deepEqual(held.blockers, ['recovery_approval']);
  assert.deepEqual(state().control.failures, ['transition']);
  const recovered = await recoverTradingTransition(
    source,
    report,
    evidence,
    approval(app, evidence),
  );
  assert.equal(recovered.outcome, 'recovered');
  assert.equal(recovered.reconciledAt, source.now());
  assert.deepEqual(state().control.failures, []);
  assert.equal(state().control.history.at(-1).action, 'recovery');
  assert.deepEqual(orders, []);
});

test('the recovery approval and healthy checks expire while the account read is in flight', async (t) => {
  const app = await setup(t);
  assert.equal((await app.run({ ...app.evidence, dot: 'active' }))[0].reason, 'transition');
  app.setTime('13:45:06');
  const evidence = healthy(app);
  const decision = approval(app, evidence);
  const snapshot = app.source.snapshot;
  app.source.snapshot = async () => {
    app.setTime('13:50:03.001');
    return snapshot();
  };
  const result = await recoverTradingTransition(app.source, app.report, evidence, decision);
  assert.equal(result.outcome, 'held');
  assert.deepEqual(result.blockers, ['recovery_evidence_changed']);
  assert.deepEqual(app.state().control.failures, ['transition']);
  assert.deepEqual(app.orders, []);
});

test('approval is bound to the failure revision, full scope, release, receiver and checks', async (t) => {
  const app = await setup(t);
  await app.run({ ...app.evidence, permissions: 'unverified' });
  app.setTime('13:45:06');
  const evidence = healthy(app);
  const decision = approval(app, evidence);
  const snapshot = app.source.snapshot;
  app.source.snapshot = () => assert.fail('unapproved recovery requested an account snapshot');
  for (const change of [
    { mode: 'live' },
    { action: 'approve_transition' },
    { scope: { ...decision.scope, initialKrw: 2000000n } },
    { scope: { ...decision.scope, accountId: 'other-account' } },
    { scope: { ...decision.scope, strategyVersion: 'other-strategy' } },
    { scope: { ...decision.scope, annualVolatilityLimit: 25 } },
    { version: 'b'.repeat(40) },
    { recipient: 'synthetic-other' },
    { observedAt: evidence.investmentReport.checkedAt },
    { approvedAt: evidence.observedAt },
    { approvedAt: at('13:45:07') },
  ]) {
    const result = await recoverTradingTransition(app.source, app.report, evidence, {
      ...decision,
      ...change,
    });
    assert.deepEqual(result.blockers, ['recovery_approval'], JSON.stringify(Object.keys(change)));
  }
  const restored = await recoverTradingTransition(
    app.source,
    app.report,
    app.evidence,
    approval(app, app.evidence),
  );
  assert.deepEqual(restored.blockers, ['stale_checks']);
  app.source.snapshot = snapshot;
  await app.run({ ...evidence, permissions: 'unverified' });
  app.setTime('13:45:10');
  const current = healthy(app, '13:45:07', '13:45:08');
  app.source.snapshot = () => assert.fail('stale revision requested an account snapshot');
  const stale = { ...approval(app, current, '13:45:09'), revision: decision.revision };
  assert.deepEqual(
    (await recoverTradingTransition(app.source, app.report, current, stale)).blockers,
    ['recovery_approval'],
  );
  assert.deepEqual(app.orders, []);
});

test('a restarted scheduler preserves the unresolved buy, cap and notification attempts without replay', async (t) => {
  const app = await setup(t, true);
  const console = await supervised(t, app);
  app.inbox.loseBuy = true;
  const dispatched = await console.run();
  assert.deepEqual(
    dispatched.map((row) => row.status),
    ['accepted', 'acceptance_unknown'],
  );
  await console.stream.body.cancel();

  app.setTime('13:45:02');
  assert.equal((await app.run({ ...app.evidence, mcp: 'active' }))[0].reason, 'transition');
  const before = app.state();
  const requestCounts = [app.orders.length, app.notices.length];
  const evidence = healthy(app);
  const worker = fileURLToPath(new URL('./trading-recovery-worker.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      worker,
      JSON.stringify({
        directory: app.directory,
        port: app.port,
        time: at('13:45:06'),
        report: app.report,
        slot: { ...app.slot, trigger: 'manual' },
        evidence,
        sell: app.orders[0],
      }),
    ],
    { env: {}, timeout: 10000 },
  );
  assert.deepEqual(JSON.parse(stdout), [{ status: 'held', reason: 'transition' }]);
  assert.equal(app.state().asOf, at('13:45:06'));

  app.setTime('13:45:06');
  const result = await recoverTradingTransition(
    app.source,
    app.report,
    evidence,
    approval(app, evidence),
  );
  assert.equal(result.outcome, 'held');
  assert.deepEqual(result.restrictions, ['transition', 'broker_confirmation_required']);
  assert.equal(result.reconciledAt, null);
  assert.deepEqual(result.cumulativeBuys, {
    approvedCapUsdCents: '16008',
    spentUsdCents: '0',
    reservedUsdCents: '16008',
    remainingUsdCents: '0',
    exceeded: false,
  });

  const after = app.state();
  assert.equal(after.attempts[1].receipt.status, 'acceptance_unknown');
  for (const key of ['attempts', 'supervision', 'sessions', 'journal', 'notifications', 'control'])
    assert.deepEqual(after[key], before[key]);
  assert.deepEqual([app.orders.length, app.notices.length], requestCounts);
});

test('an authenticated manual stop and a separate control fault survive transition recovery attempts', async (t) => {
  const app = await setup(t, true);
  const operator = await supervised(t, app);
  await operator.stream.body.cancel();
  assert.equal((await operator.stop()).status, 303);
  recordTradingFailure(app.source, 'control');
  await app.run({ ...app.evidence, permissions: 'unverified' });
  const before = app.state();
  app.setTime('13:45:06');
  const evidence = healthy(app);
  const decision = approval(app, evidence);
  const result = await recoverTradingTransition(app.source, app.report, evidence, decision, {
    control: 'verified',
  });
  assert.equal(result.outcome, 'held');
  assert.deepEqual(result.restrictions, ['emergency_stop', 'control', 'transition']);
  assert.equal(result.reconciledAt, app.source.now());
  assert.deepEqual(app.state().control, before.control);
  assert.deepEqual(app.state().supervision, before.supervision);
  assert.deepEqual(app.orders, []);
});

test('a stale snapshot holds recovery and a later matching account can recover without rerunning a missed slot', async (t) => {
  const app = await setup(t, true);
  const operator = await supervised(t, app);
  assert.deepEqual(
    (await operator.run()).map((row) => row.status),
    ['accepted', 'accepted'],
  );
  await operator.stream.body.cancel();
  app.setTime('13:45:02');
  await app.run({ ...app.evidence, mcp: 'active' });
  const before = app.state();
  const takeSnapshot = app.source.snapshot;
  const stale = takeSnapshot();
  app.setTime('13:50:06');
  const evidence = healthy(app, '13:50:03', '13:50:04');
  app.source.snapshot = () => stale;
  const rejected = await recoverTradingTransition(
    app.source,
    app.report,
    evidence,
    approval(app, evidence, '13:50:05'),
  );
  assert.equal(rejected.outcome, 'held');
  assert.equal(rejected.reconciledAt, null);
  assert.ok(rejected.restrictions.includes('reconciliation_required'));
  app.source.snapshot = takeSnapshot;
  await monitorTradingNotifications(app.source);
  const recovered = await recoverTradingTransition(
    app.source,
    app.report,
    evidence,
    approval(app, evidence, '13:50:05'),
  );
  assert.equal(recovered.outcome, 'recovered');
  assert.equal(recovered.reconciledAt, at('13:50:06'));
  assert.equal(recovered.cumulativeBuys.reservedUsdCents, '16008');
  assert.equal(recovered.cumulativeBuys.remainingUsdCents, '0');
  assert.deepEqual(recovered.restrictions, ['notification_pending']);
  const recoveredState = app.state();
  const replay = await recoverTradingTransition(app.source, app.report, evidence);
  assert.equal(replay.outcome, 'no_transition_failure');
  assert.deepEqual(app.state(), recoveredState);
  assert.equal((await app.run(evidence))[0].reason, 'outside_window');
  assert.equal(app.state().notifications.immediate.status, 'accepted');
  const notices = app.notices.slice();
  assert.equal(
    await runTradingReportJob(app.source, app.report, {
      ...app.slot,
      action: 'daily',
      trigger: 'manual',
    }),
    null,
  );
  await monitorTradingNotifications(app.source);
  assert.deepEqual(app.notices, notices);
  assert.deepEqual(
    app.orders.map(({ side }) => side),
    ['SELL', 'BUY'],
  );
  for (const key of ['attempts', 'supervision', 'sessions', 'journal']) {
    assert.deepEqual(app.state()[key], before[key]);
  }
  assert.deepEqual(app.state().notifications.daily, before.notifications.daily);
});

test('retirement requires release-matched actual acceptance, completed drill, obsolete-path evidence and later permission', () => {
  const release = 'd'.repeat(40);
  const paths = ['oci-candidate-alert', 'oci-investment-report'];
  const actual = { mode: 'actual', release, at: at('14:00:01'), reference: 'acceptance-record' };
  const drill = { mode: 'synthetic', release, at: at('14:00:02'), reference: 'recovery-drill' };
  const obsolete = {
    release,
    paths: [...paths].reverse(),
    at: at('14:00:03'),
    reference: 'path-inventory',
  };
  const permission = { action: 'approve_retirement', release, paths, at: at('14:00:04') };
  const inspect = (evidence) => assessTradingRetirement(release, paths, at('14:00:05'), evidence);
  assert.deepEqual(inspect({ drill }), {
    rehearsalComplete: true,
    actualAccepted: false,
    eligible: false,
    blockers: ['actual_acceptance', 'obsolete_paths', 'retirement_approval'],
  });
  const all = { actual, drill, obsolete, permission };
  for (const [change, reason] of [
    [{ actual: { ...actual, mode: 'synthetic' } }, 'actual_acceptance'],
    [{ drill: { ...drill, release: 'e'.repeat(40) } }, 'recovery_drill'],
    [{ obsolete: { ...obsolete, paths: paths.slice(0, 1) } }, 'obsolete_paths'],
    [{ permission: { ...permission, paths: [...paths, 'toss-query'] } }, 'retirement_approval'],
    [{ permission: { ...permission, at: obsolete.at } }, 'retirement_approval'],
    [{ permission: { ...permission, at: at('14:00:06') } }, 'retirement_approval'],
    [
      { permission: { ...permission, action: 'approve_transition_recovery' } },
      'retirement_approval',
    ],
  ]) {
    const result = inspect({ ...all, ...change });
    assert.equal(result.eligible, false);
    assert.deepEqual(result.blockers, [reason]);
  }
  assert.deepEqual(inspect(all), {
    rehearsalComplete: true,
    actualAccepted: true,
    eligible: true,
    blockers: [],
  });
});

test('a new failure during the account read invalidates the in-flight recovery', async (t) => {
  const app = await setup(t);
  await app.run({ ...app.evidence, schedule: 'unverified' });
  app.setTime('13:45:06');
  const evidence = healthy(app);
  const before = app.state();
  const takeSnapshot = app.source.snapshot;
  app.source.snapshot = () => {
    app.setTime('13:45:07');
    recordTradingFailure(app.source, 'transition');
    return takeSnapshot();
  };
  const held = await recoverTradingTransition(
    app.source,
    app.report,
    evidence,
    approval(app, evidence),
  );
  assert.equal(held.outcome, 'held');
  const after = app.state();
  assert.notEqual(after.control.revision, before.control.revision);
  assert.deepEqual(after.control.history.slice(0, -1), before.control.history);
  assert.equal(after.control.history.at(-1).action, 'failure');
  assert.deepEqual(after.control.failures, ['transition']);
  assert.deepEqual(app.orders, []);
});

test('a pending immediate notice remains queued for monitoring when recovery is requested', async (t) => {
  const app = await setup(t);
  recordTradingFailure(app.source, 'transition');
  const before = app.state();
  assert.equal(before.notifications.immediate.status, 'pending');
  app.setTime('13:45:06');
  const evidence = healthy(app);
  const decision = approval(app, evidence);
  const snapshot = app.source.snapshot;
  app.source.snapshot = () =>
    assert.fail('recovery ran while an immediate notification was pending');
  const held = await recoverTradingTransition(app.source, app.report, evidence, decision);
  assert.equal(held.outcome, 'held');
  assert.deepEqual(held.blockers, ['notification_pending']);
  assert.deepEqual(app.state(), before);
  assert.equal(app.notices.length, 1);
  app.source.snapshot = snapshot;
  await monitorTradingNotifications(app.source);
  await monitorTradingNotifications(app.source);
  assert.equal(app.notices.length, 2);
  assert.equal(app.state().notifications.immediate.status, 'accepted');
  assert.deepEqual(app.state().control.failures, ['transition']);
});

test('a fresh delivery probe and transition recovery preserve earlier immediate sends and daily state', async (t) => {
  const app = await setup(t);
  const { source, state, report, inbox } = app;
  const daily = state().notifications.daily;
  inbox.reply = (res) => res.writeHead(408).end();
  assert.equal((await app.run({ ...app.evidence, mcp: 'active' }))[0].reason, 'transition');
  const unknown = { at: at('13:45:00'), status: 'unknown', reasons: ['control_fault'] };
  assert.deepEqual(state().notifications.immediate, unknown);
  assert.deepEqual(state().control.failures, ['transition', 'notification']);

  inbox.reply = (res) => res.writeHead(202).end();
  app.setTime('13:45:02');
  assert.equal(await recoverTradingNotifications(source), false);
  assert.deepEqual(state().notifications.immediateHistory, [unknown]);
  assert.equal(state().notifications.immediate.status, 'accepted');
  assert.equal(state().notifications.immediate.probe, true);
  assert.deepEqual(state().control.failures, ['transition', 'notification']);

  app.setTime('13:45:06');
  const evidence = healthy(app);
  const recovered = await recoverTradingTransition(
    source,
    report,
    evidence,
    approval(app, evidence),
    {
      notification: 'accepted',
    },
  );
  assert.equal(recovered.outcome, 'recovered');
  const probe = {
    at: at('13:45:02'),
    status: 'accepted',
    reasons: ['control_fault'],
    probe: true,
  };
  assert.deepEqual(state().notifications.immediateHistory, [unknown, probe]);
  assert.equal(await monitorTradingNotifications(source), 'accepted');
  assert.equal(await monitorTradingNotifications(source), null);
  assert.deepEqual(state().notifications.immediateHistory, [unknown, probe]);
  assert.deepEqual(state().notifications.daily, daily);
  assert.deepEqual(app.orders, []);
  assert.deepEqual(
    app.notices.map(({ text }) => text),
    [
      '일일 요약이 준비되었습니다.',
      '긴급 확인이 필요합니다.',
      '긴급 확인이 필요합니다.',
      '긴급 확인이 필요합니다.',
    ],
  );
});

test('a new immediate event archives the prior send once and coalesces unsent events', async (t) => {
  const app = await setup(t);
  const { source, state, inbox } = app;
  inbox.reply = (res) => res.writeHead(403).end();
  assert.equal((await app.run({ ...app.evidence, mcp: 'active' }))[0].reason, 'transition');
  app.setTime('13:45:02');
  recordTradingFailure(source, 'control');
  recordTradingFailure(source, 'records');
  assert.equal(state().notifications.immediate.status, 'pending');
  const rejected = { at: at('13:45:00'), status: 'rejected', reasons: ['control_fault'] };
  assert.deepEqual(state().notifications.immediateHistory, [rejected]);

  inbox.reply = (res) => res.writeHead(202).end();
  app.setTime('13:45:03');
  assert.equal(await monitorTradingNotifications(source), 'accepted');
  assert.equal(await monitorTradingNotifications(source), null);
  assert.deepEqual(state().notifications.immediateHistory, [rejected]);
  assert.deepEqual(state().control.failures, ['transition', 'notification', 'control', 'records']);
  assert.equal(app.notices.length, 3);
  assert.deepEqual(app.orders, []);
});

for (const replacement of ['probe', 'new event'])
  test(`after a sender restart a ${replacement} preserves the interrupted attempt and the hold`, {
    timeout: 10000,
  }, async (t) => {
    const app = await setup(t);
    const { source, state, inbox } = app;
    recordTradingFailure(source, 'transition');
    const worker = fileURLToPath(new URL('./trading-recovery-worker.mjs', import.meta.url));
    const job = (time) => [
      worker,
      JSON.stringify({
        directory: app.directory,
        port: app.port,
        time: at(time),
        monitor: true,
      }),
    ];
    const arrived = Promise.withResolvers();
    inbox.reply = () => arrived.resolve();
    const sender = spawn(process.execPath, job('13:45:02'), {
      env: {},
      stdio: 'ignore',
      timeout: 7000,
    });
    const exit = once(sender, 'close');
    t.after(async () => {
      if (sender.exitCode === null && !sender.signalCode) sender.kill('SIGKILL');
      await exit;
    });
    await Promise.race([
      arrived.promise,
      exit.then(() => assert.fail('sender exited before delivery')),
    ]);
    assert.equal(sender.kill('SIGKILL'), true);
    assert.deepEqual(await exit, [null, 'SIGKILL']);
    assert.equal(state().notifications.immediate.status, 'sending');
    assert.equal(state().notifications.immediate.at, at('13:45:02'));

    inbox.reply = (res) => res.writeHead(202).end();
    const restart = await promisify(execFile)(process.execPath, job('13:45:03'), {
      env: {},
      timeout: 5000,
    });
    assert.equal(JSON.parse(restart.stdout), null);
    assert.equal(app.notices.length, 2);
    assert.equal(state().notifications.immediate.status, 'sending');
    assert.equal(state().notifications.immediateHistory, undefined);

    app.setTime('13:45:04');
    if (replacement === 'probe') {
      assert.equal(await recoverTradingNotifications(source), false);
      assert.equal(state().notifications.immediate.probe, true);
    } else {
      const fresh = source.snapshot;
      source.snapshot = () => {
        const snapshot = fresh();
        snapshot.cash.status = 'error';
        return snapshot;
      };
      assert.equal(await monitorTradingNotifications(source), 'accepted');
      assert.deepEqual(state().notifications.immediate.reasons, ['account_fault']);
    }
    assert.equal(await monitorTradingNotifications(source), null);
    assert.deepEqual(state().notifications.immediateHistory, [
      { at: at('13:45:02'), status: 'interrupted', reasons: ['control_fault'] },
    ]);
    assert.deepEqual(state().control.failures, ['transition', 'notification']);
    assert.equal(app.notices.length, 3);
    assert.deepEqual(app.orders, []);
  });

test('an outage and an unapproved probe leave the buy hold without creating send history', async (t) => {
  const app = await setup(t);
  const { source, state } = app;
  const approvedChannel = source.notificationChannel;
  recordTradingNotificationOutage(source);
  source.notificationChannel = { ...approvedChannel, approval: undefined };
  assert.equal(await recoverTradingNotifications(source), false);
  assert.equal(state().notifications.immediate.status, 'unapproved');
  assert.deepEqual(state().control.failures, ['notification']);
  assert.equal(app.notices.length, 1);

  source.notificationChannel = approvedChannel;
  app.setTime('13:45:02');
  assert.equal(await recoverTradingNotifications(source), true);
  assert.equal(state().notifications.immediateHistory, undefined);
  assert.deepEqual(state().control.failures, []);
  assert.equal(app.notices.length, 2);
  assert.deepEqual(app.orders, []);
});

test('the owner cannot clear a transition failure with a raw approval flag', async (t) => {
  const app = await setup(t);
  await app.run({ ...app.evidence, mac: 'active' });
  const before = app.state();
  assert.equal(
    await recoverTradingControl(app.source, before.control.revision, {
      transition: 'user_approved',
    }),
    false,
  );
  assert.deepEqual(app.state(), before);
  assert.deepEqual(app.orders, []);
});

test('a failed snapshot still records an account fault when recovery approval expires mid-read', async (t) => {
  const app = await setup(t);
  await app.run({ ...app.evidence, dot: 'active' });
  app.setTime('13:45:06');
  const evidence = healthy(app);
  const decision = approval(app, evidence);
  app.source.snapshot = async () => {
    app.setTime('13:50:03.001');
    throw new Error('synthetic snapshot unavailable');
  };
  await assert.rejects(
    recoverTradingTransition(app.source, app.report, evidence, decision),
    /synthetic snapshot unavailable/,
  );
  assert.equal(app.state().mismatch, true);
  assert.ok(app.state().notifications.immediate.reasons.includes('account_fault'));
  assert.deepEqual(app.state().control.failures, ['transition']);
  assert.deepEqual(app.orders, []);
});

test('runtime isolation failures stop orders and incomplete conflict checks prevent recovery', async (t) => {
  const app = await setup(t);
  const { source, report, orders, state } = app;
  const unsafe = structuredClone(app.evidence);
  unsafe.runtime.report = { ...unsafe.runtime.report, writeAttempts: true };
  assert.deepEqual(await app.run(unsafe), [{ status: 'held', reason: 'transition' }]);
  assert.deepEqual(orders, []);
  app.setTime('13:45:06');
  const safe = healthy(app);
  const decision = approval(app, safe);
  for (const [field, change, reason] of [
    ['paper', { state: safe.runtime.live.state }, 'stateIsolation'],
    ['paper', { credential: safe.runtime.live.credential }, 'stateIsolation'],
    ['live', { state: safe.runtime.scheduled.tossState }, 'stateIsolation'],
    ['report', { orderKey: true }, 'authoritySeparation'],
    ['alert', { writeAttempts: true }, 'authoritySeparation'],
    ['alert', { user: safe.runtime.orderUser }, 'authoritySeparation'],
    ['mac', { tokenRefresh: 'active' }, 'mac'],
    ['dot', { scheduled: 'unknown' }, 'dot'],
    ['mcp', { connected: true }, 'mcp'],
    ['mcp', { inFlight: 1 }, 'mcp'],
    ['mcp', { toolAccess: undefined }, 'mcp'],
  ]) {
    const facts = structuredClone(safe);
    Object.assign(facts.runtime[field], change);
    const result = await recoverTradingTransition(source, report, facts, decision);
    assert.ok(result.blockers.includes(reason), reason);
    assert.deepEqual(state().control.failures, ['transition']);
  }
  assert.equal(
    (await recoverTradingTransition(source, report, safe, decision)).outcome,
    'recovered',
  );
  assert.deepEqual(orders, []);
});
