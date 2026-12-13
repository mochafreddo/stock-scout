import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as access from '../scripts/trading-data-access.ts';

test('allows the requested local use when access, processing and coverage are confirmed', () => {
  const evidence = { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' };

  assert.deepEqual(access.assessTradingDataUse(evidence), { status: 'eligible', blockers: [] });
  assert.deepEqual(access.assessTradingDataUse({ ...evidence, coverage: undefined }), {
    status: 'held',
    blockers: [{ requirement: 'coverage', reason: 'unconfirmed' }],
  });
});

test('holds persistent storage until the requested period is covered', () => {
  const evidence = { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' };

  assert.deepEqual(access.assessTradingDataUse(evidence, { retentionDays: 7 }).blockers, [
    { requirement: 'retention', reason: 'unconfirmed' },
  ]);
  const sevenDays = { ...evidence, maxRetentionDays: 7 };
  assert.equal(access.assessTradingDataUse(sevenDays, { retentionDays: 7 }).status, 'eligible');
  assert.deepEqual(access.assessTradingDataUse(sevenDays, { retentionDays: 8 }).blockers, [
    { requirement: 'retention', reason: 'duration_exceeded' },
  ]);
});

test('requires separate external transfer evidence and reports all applicable blockers', () => {
  const evidence = { access: 'confirmed', processing: 'confirmed', coverage: 'confirmed' };

  assert.equal(
    access.assessTradingDataUse({ ...evidence, transfer: 'confirmed' }, { transfer: true }).status,
    'eligible',
  );
  assert.deepEqual(access.assessTradingDataUse(evidence, { transfer: true }).blockers, [
    { requirement: 'transfer', reason: 'unconfirmed' },
  ]);
  assert.deepEqual(
    access.assessTradingDataUse(
      { processing: 'confirmed', transfer: 'denied' },
      { retentionDays: 1, transfer: true },
    ),
    {
      status: 'held',
      blockers: [
        { requirement: 'access', reason: 'unconfirmed' },
        { requirement: 'coverage', reason: 'unconfirmed' },
        { requirement: 'retention', reason: 'unconfirmed' },
        { requirement: 'transfer', reason: 'denied' },
      ],
    },
  );
});

test('holds a request plan when the shared window leaves too few HTTP starts', () => {
  const window = { windowMs: 300_000, otherRequests: 120 };

  assert.deepEqual(access.assessTradingRequestBudget({ ...window, requiredRequests: 181 }), {
    status: 'held',
    reason: 'request_limit',
    maxRequests: 180,
    shortfall: 1,
  });
  assert.deepEqual(access.assessTradingRequestBudget({ ...window, requiredRequests: 180 }), {
    status: 'within_request_limit',
    maxRequests: 180,
  });
});

test('also applies the HTTP cap for a single execution or a candle batch', () => {
  const plan = { windowMs: 300_000, requiredRequests: 11 };

  assert.deepEqual(access.assessTradingRequestBudget({ ...plan, execution: 'single' }), {
    status: 'held',
    reason: 'request_limit',
    maxRequests: 10,
    shortfall: 1,
  });
  assert.deepEqual(access.assessTradingRequestBudget({ ...plan, execution: 'batch' }), {
    status: 'within_request_limit',
    maxRequests: 40,
  });
});

test('holds unknown request demand instead of treating an uncounted market or page as zero', () => {
  assert.deepEqual(access.assessTradingRequestBudget({ windowMs: 300_000 }), {
    status: 'held',
    reason: 'request_count_unconfirmed',
    maxRequests: 300,
  });
});
