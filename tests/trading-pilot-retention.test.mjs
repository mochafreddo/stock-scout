import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { assessTradingDataUse, requiredPilotItems } from '../scripts/trading-data-access.ts';
import * as pilot from '../scripts/trading-pilot-retention.ts';
import { openConsole } from './trading-console-fixture.mjs';

const evidence = { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' };
const now = Date.UTC(2026, 11, 20);
const review = {
  authority: 'personal',
  purpose: 'Synthetic verification',
  source: 'Synthetic terms and applicable agreement',
  reason: 'Private trial reconciliation',
  environment: 'private-oci',
  ownerOnly: true,
  combinationReviewed: true,
  completeWhen: 'Reconciliation ends',
  neededUntil: now + 300,
  expiresAt: now + 500,
};

test('even same-day storage needs affirmative scoped evidence and enough time', () => {
  assert.equal(assessTradingDataUse(evidence).status, 'eligible');
  const assess = (changes, extra = {}) =>
    assessTradingDataUse(
      { ...evidence, ...extra },
      { storage: { item: 'fills', now, review: { ...review, ...changes } } },
    ).status;
  for (const changes of [
    { authority: 'denied' },
    { authority: 'unconfirmed' },
    { reason: '' },
    { source: ' ' },
    { ownerOnly: false },
    { environment: '' },
    { combinationReviewed: false },
    { completeWhen: '' },
    { expiresAt: now + 299 },
    { providerUntil: now + 299 },
    { providerUntil: NaN },
  ])
    assert.equal(assess(changes), 'held');
  assert.equal(assess({}, { maxRetentionDays: 0 }), 'held');
  assert.equal(assess({ providerUntil: now + 300 }), 'eligible');
  assert.equal(assess({ authority: 'provider' }), 'eligible');
  assert.equal(assess({}), 'eligible');
  for (const item of ['prices', 'rank', 'indicators', 'statistics', 'operations'])
    assert.equal(assessTradingDataUse(evidence, { storage: { item, now, review } }).status, 'held');
});

function fixture(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'retention-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now });
  const source = { directory, accountId: 'private-account-1', environment: 'private-oci' };
  const reviews = Object.fromEntries(requiredPilotItems.map((key) => [key, { ...review }]));
  return { source, plan: { evidence, reviews, runUntil: now + 250 } };
}
test('required records cover the entire run and restart never moves a deadline', (t) => {
  const { source, plan } = fixture(t);
  for (const fills of [
    undefined,
    { ...review, environment: 'elsewhere' },
    { ...review, providerUntil: now + 200 },
    { ...review, neededUntil: now + 100 },
  ]) {
    assert.equal(
      pilot.startPilotRetention(source, { ...plan, reviews: { ...plan.reviews, fills } }),
      'held',
    );
    assert.deepEqual(readdirSync(source.directory), []);
  }
  plan.reviews.operations = review;
  assert.equal(pilot.startPilotRetention(source, plan), 'ready');
  assert.throws(() => pilot.startPilotRetention(source, plan));
  assert.equal(pilot.resumePilotRetention(source), 'ready');
  assert.throws(() => pilot.resumePilotRetention({ ...source, accountId: 'different' }));
  t.mock.timers.tick(250);
  assert.equal(pilot.resumePilotRetention(source), 'held');
});

const sample = {
  item: 'sample',
  market: 'NYSE',
  symbol: 'XYZ',
  isin: 'US1234567890',
  selected: '2026-12-18',
  member: 0,
};
const fill = {
  item: 'fills',
  day: 1,
  candidate: 0,
  member: 0,
  side: 'buy',
  amountCents: 123456,
  quantityMicros: 1000000,
  feeCents: 62,
};
const stats = { item: 'statistics', candidate: 0, outcome: 'positive' };
test('only approved fields survive, required inputs expire at equality, coarse statistics have their own clock', (t) => {
  const { source, plan } = fixture(t);
  plan.reviews.sample.providerUntil = now + 350;
  plan.reviews.statistics = { ...review, expiresAt: now + 700, nonReconstructible: true };
  assert.equal(pilot.startPilotRetention(source, plan), 'ready');
  for (const row of [
    { ...fill, price: 1 },
    { ...sample, band: 'low' },
    { ...stats, outcome: '123456' },
    { ...stats, price: 1 },
    { item: 'bars' },
    { ...fill, member: -1 },
  ])
    assert.throws(() => pilot.appendPilotRecords(source, [sample, row]));
  assert.deepEqual(pilot.readPilotRecords(source), []);
  assert.equal(
    pilot.appendPilotRecords(source, [
      sample,
      fill,
      stats,
      { item: 'operations', day: 1, status: 'failed' },
    ]),
    3,
  );
  t.mock.timers.tick(349);
  assert.deepEqual(pilot.readPilotRecords(source), [sample, fill, stats]);
  t.mock.timers.tick(1);
  assert.deepEqual(pilot.readPilotRecords(source), [fill, stats]);
  t.mock.timers.tick(151);
  assert.deepEqual(pilot.readPilotRecords(source), [stats]);
  assert.throws(() => pilot.appendPilotRecords(source, [fill]));
});

test('purpose completion survives failed deletion and restart, idle cleanup retries and erases expired pages', (t) => {
  const { source, plan } = fixture(t);
  plan.reviews.operations = { ...review, separated: true, expiresAt: now + 800 };
  pilot.startPilotRetention(source, plan);
  const ops = { item: 'operations', day: 1, status: 'completed' };
  pilot.appendPilotRecords(source, [sample, fill, ops]);
  const path = join(source.directory, 'pilot.sqlite');
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fail BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT,'full'); END");
  assert.equal(pilot.completePilotPurpose(source, 'fills'), 'pending');
  assert.equal(pilot.resumePilotRetention(source), 'held');
  assert.deepEqual(pilot.readPilotRecords(source), [sample, ops]);
  assert.throws(() => pilot.appendPilotRecords(source, [fill]));
  assert.ok(readFileSync(path).includes('123456,'));
  t.mock.timers.tick(500);
  assert.deepEqual(pilot.readPilotRecords(source), [ops]);
  db.exec('DROP TRIGGER fail');
  assert.equal(pilot.sweepPilotRetention(source), 'clean');
  assert.deepEqual(readdirSync(source.directory), ['pilot.sqlite']);
  const bytes = readFileSync(path);
  for (const token of ['US1234567890', '123456,', 'quantityMicros'])
    assert.ok(!bytes.includes(token));
  assert.deepEqual(pilot.readPilotRecords(source), [ops]);
  t.mock.timers.tick(300);
  pilot.sweepPilotRetention(source);
  assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n, 0);
});

test('authenticated pilot report rechecks the clock per request without disclosing the sample or raw trades', async (t) => {
  const { source, plan } = fixture(t);
  const valuation = {
    item: 'valuation',
    day: 1,
    candidate: 0,
    equityCents: 81000,
    realizedCents: 10,
    unrealizedCents: 990,
    drawdownBps: 0,
  };
  pilot.startPilotRetention(source, plan);
  pilot.appendPilotRecords(source, [sample, fill, valuation]);
  const { get, post, passphrase } = await openConsole(t, undefined, source);
  const path = '/pilot.json';
  assert.equal((await get(path)).status, 401);
  const cookie = (await post('/session', passphrase)).headers.get('set-cookie').split(';')[0];
  t.mock.timers.tick(499);
  assert.deepEqual(await (await get(path, cookie)).json(), [valuation]);
  t.mock.timers.tick(1);
  assert.deepEqual(await (await get(path, cookie)).json(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(await (await get(path, cookie)).json(), []);
});

test('idle worker schedules the first expiry and retries failed cleanup without a report or a session', (t) => {
  const { source, plan } = fixture(t);
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  pilot.startPilotRetention(source, plan);
  pilot.appendPilotRecords(source, [sample]);
  const db = new DatabaseSync(join(source.directory, 'pilot.sqlite'));
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fail BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT,'full'); END");
  const count = (table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  const stop = pilot.watchPilotRetention(source);
  t.after(stop);
  t.mock.timers.tick(499);
  assert.equal(count('policy'), 7);
  t.mock.timers.tick(1);
  assert.equal(count('policy'), 0);
  assert.equal(count('records'), 1);
  db.exec('DROP TRIGGER fail');
  t.mock.timers.tick(60000);
  assert.equal(count('records'), 0);
});

test('a review needs a purpose and cannot override the provider or enable transfer', () => {
  const storage = { item: 'sample', review: { ...review, purpose: '' }, now };
  assert.equal(assessTradingDataUse(evidence, { storage }).status, 'held');
  assert.deepEqual(
    assessTradingDataUse(evidence, { storage: { ...storage, review }, transfer: true }).blockers,
    [{ requirement: 'transfer', reason: 'denied' }],
  );
  assert.equal(
    assessTradingDataUse(
      { ...evidence, maxRetentionDays: 2 },
      { storage: { ...storage, review }, retentionDays: 1 },
    ).status,
    'held',
  );
});

test('a stored report must match its permitted record type and field list', (t) => {
  const { source, plan } = fixture(t);
  pilot.startPilotRetention(source, plan);
  pilot.appendPilotRecords(source, [fill]);
  const db = new DatabaseSync(join(source.directory, 'pilot.sqlite'));
  try {
    db.prepare('UPDATE records SET body=?').run(
      JSON.stringify({ item: 'operations', day: 1, status: 'failed' }),
    );
  } finally {
    db.close();
  }
  assert.throws(() => pilot.readPilotRecords(source));
});

test('documented personal storage can cover a multi-day request without a numeric provider cap', () => {
  const storage = {
    item: 'sample',
    now,
    review: { ...review, neededUntil: now + 86400000, expiresAt: now + 86400000 },
  };
  assert.equal(assessTradingDataUse(evidence, { storage, retentionDays: 1 }).status, 'eligible');
  assert.equal(assessTradingDataUse(evidence, { storage, retentionDays: 2 }).status, 'held');
});

test('sparse positions cannot poison subsequent report reads', (t) => {
  const { source, plan } = fixture(t);
  pilot.startPilotRetention(source, plan);
  const balance = { item: 'balances', day: 1, candidate: 0, cashCents: 80000, positions: [] };
  assert.throws(() => pilot.appendPilotRecords(source, [{ ...balance, positions: Array(1) }]));
  assert.equal(pilot.appendPilotRecords(source, [balance]), 1);
  assert.deepEqual(pilot.readPilotRecords(source), [balance]);
});

test('revoke first even when policy deletion fails and the store is reopened', (t) => {
  const { source, plan } = fixture(t);
  pilot.startPilotRetention(source, plan);
  pilot.appendPilotRecords(source, [sample, fill]);
  const db = new DatabaseSync(join(source.directory, 'pilot.sqlite'));
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fail BEFORE DELETE ON policy BEGIN SELECT RAISE(ABORT,'full'); END");
  assert.equal(pilot.completePilotPurpose(source, 'fills'), 'pending');
  assert.deepEqual(pilot.readPilotRecords(source), [sample]);
  assert.equal(pilot.resumePilotRetention(source), 'held');
  db.exec('DROP TRIGGER fail');
  assert.equal(pilot.sweepPilotRetention(source), 'clean');
  assert.equal(db.prepare("SELECT count(*) AS n FROM policy WHERE item='fills'").get().n, 0);
});

test('a batch crossing its cutoff cannot commit or release stale data', (t) => {
  const { source, plan } = fixture(t);
  pilot.startPilotRetention(source, plan);
  const original = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
    const statement = original.call(this, sql, ...args);
    if (sql.includes('INSERT INTO records')) {
      const perform = statement.run.bind(statement);
      statement.run = (...params) => {
        const result = perform(...params);
        t.mock.timers.tick(250);
        return result;
      };
    }
    return statement;
  });
  assert.throws(() => pilot.appendPilotRecords(source, [fill]));
  assert.deepEqual(pilot.readPilotRecords(source), []);
});

test('rows expiring during decoding cannot leave the store', (t) => {
  const { source, plan } = fixture(t);
  pilot.startPilotRetention(source, plan);
  pilot.appendPilotRecords(source, [sample]);
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (...args) => {
    const value = parse(...args);
    if (value?.item === 'sample') t.mock.timers.tick(500);
    return value;
  });
  assert.deepEqual(pilot.readPilotRecords(source), []);
});

test('the retained runner holds before calculation on insufficient evidence and after revocation', (t) => {
  const { source, plan } = fixture(t);
  let calls = 0;
  const run = (history) => {
    calls++;
    return history.length ? [fill] : [sample];
  };
  assert.equal(pilot.runRetainedPilot(source, run, { ...plan, reviews: {} }), 'held');
  assert.equal(calls, 0);
  assert.equal(pilot.runRetainedPilot(source, run, plan), 'ready');
  assert.equal(pilot.runRetainedPilot(source, run), 'ready');
  assert.deepEqual(pilot.readPilotRecords(source), [sample, fill]);
  pilot.completePilotPurpose(source, 'sample');
  assert.equal(pilot.runRetainedPilot(source, run), 'held');
  assert.equal(calls, 2);
});
