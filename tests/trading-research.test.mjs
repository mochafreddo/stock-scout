import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { orderDraft } from '../scripts/toss-order-draft.ts';
import * as research from '../scripts/trading-research.ts';

test('AI, search and disclosure receivers get only independent research inputs', async () => {
  const received = [];
  const receive = (request) => received.push(request);
  const protectedInputs = {
    account: 'PRIVATE_ACCOUNT_42',
    holding: 'PRIVATE_SYMBOL_68',
    quote: '192.876543',
    signal: 'unusual momentum PRIVATE_SYMBOL_68',
  };
  for (const service of ['codex', 'search', 'disclosure']) {
    await research.requestResearch(service, receive);
    await assert.rejects(research.requestResearch({ service, ...protectedInputs }, receive));
    await assert.rejects(research.requestResearch(protectedInputs.signal, receive));
  }
  assert.deepEqual(
    received.map((request) => request.service),
    ['codex', 'search', 'disclosure'],
  );
  const [codex, search, disclosure] = received;
  assert.deepEqual(codex.synthetic, {
    close: [100, 105, 102, 106],
    benchmarkClose: [100, 101, 102, 103],
  });
  assert.deepEqual(search, {
    service: 'search',
    query: 'SEC EDGAR Form 8-K amendments filing timestamp',
  });
  assert.deepEqual(disclosure, { service: 'disclosure', url: 'https://www.sec.gov/edgar/search/' });
  const wire = JSON.stringify(received);
  for (const value of Object.values(protectedInputs)) assert.equal(wire.includes(value), false);
});

const script = fileURLToPath(new URL('../scripts/trading-research.ts', import.meta.url));
function runResearch(...args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.ifError(result.error);
  return result;
}

test('request command emits a Codex handoff and rejects protected options', async () => {
  const request = await research.requestResearch('codex', (packet) => packet);
  const output = runResearch('request', 'codex');
  assert.equal(output.status, 0, output.stderr);
  assert.deepEqual(JSON.parse(output.stdout), request);
  const protectedArg = 'PRIVATE_SYMBOL_FROM_SIGNAL';
  const invalid = runResearch('request', 'search', protectedArg);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.equal(invalid.stderr.includes(protectedArg), false);
});

const original = {
  filingId: 'synthetic-filing',
  revisionId: 'v1',
  availableAt: '2026-01-02T14:00:00Z',
};
const correction = {
  filingId: 'synthetic-filing',
  revisionId: 'v2',
  availableAt: '2026-01-03T14:00:00.0001Z',
};
const experiment = {
  id: 'run-1',
  previousId: null,
  asOf: '2026-01-03T14:00:00Z',
  hypothesis: 'Momentum filters false breakout signals',
  conditions: 'Complete daily bars, momentum enabled and disabled',
  changeReason: 'Initial exploration',
  filings: [{ filingId: original.filingId, revisionId: original.revisionId }],
  outcome: { status: 'completed', summary: 'No improvement in synthetic returns' },
};

function runHistory(t, history, mode = 0o600) {
  const directory = mkdtempSync(join(tmpdir(), 'trading-research-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'history.json');
  writeFileSync(file, JSON.stringify(history), { mode });
  chmodSync(file, mode);
  return runResearch('history', file);
}

test('history links each experiment to the filing revision usable at the cutoff', (t) => {
  const afterCorrection = {
    ...experiment,
    id: 'run-2',
    previousId: 'run-1',
    asOf: '2026-01-03T09:00:00.0001-05:00',
    filings: [{ filingId: correction.filingId, revisionId: correction.revisionId }],
  };
  const output = runHistory(t, {
    disclosures: [correction, original],
    experiments: [experiment, afterCorrection],
  });
  assert.equal(output.status, 0, output.stderr);
  const { experiments } = JSON.parse(output.stdout);
  assert.deepEqual(
    experiments.map((row) => row.filings),
    [[original], [correction]],
  );
  assert.equal(experiments[0].hypothesis, experiment.hypothesis);
  assert.equal(experiments[0].conditions, experiment.conditions);
  assert.deepEqual(experiments[0].outcome, experiment.outcome);
});

test('history rejects future or superseded filing evidence', (t) => {
  const earlyCorrection = {
    ...experiment,
    filings: [{ filingId: correction.filingId, revisionId: correction.revisionId }],
  };
  const lateOriginal = { ...experiment, asOf: correction.availableAt };
  for (const invalid of [earlyCorrection, lateOriginal]) {
    const output = runHistory(t, { disclosures: [original, correction], experiments: [invalid] });
    assert.equal(output.status, 1);
    assert.equal(output.stdout, '');
    assert.match(output.stderr, /RESEARCH_HISTORY_INVALID/);
  }
});

test('history preserves failed and stopped experiments, reasons and a pending follow-up', (t) => {
  const failed = { ...experiment, outcome: { status: 'failed', summary: 'Codex timed out' } };
  const stopped = {
    ...failed,
    id: 'run-2',
    previousId: 'run-1',
    outcome: { status: 'stopped', summary: 'No complete bars' },
    changeReason: 'Add a complete-bar preflight',
  };
  const pending = { ...stopped, id: 'run-3', previousId: 'run-2', outcome: null };
  const output = runHistory(t, {
    disclosures: [original],
    experiments: [failed, stopped, pending],
  });
  assert.equal(output.status, 0, output.stderr);
  const { experiments } = JSON.parse(output.stdout);
  assert.deepEqual(
    experiments.map(({ id, previousId, outcome, changeReason }) => ({
      id,
      previousId,
      outcome,
      changeReason,
    })),
    [failed, stopped, pending].map(({ id, previousId, outcome, changeReason }) => ({
      id,
      previousId,
      outcome,
      changeReason,
    })),
  );
});

test('history refuses a shared file without emitting its contents', (t) => {
  const output = runHistory(t, { disclosures: [original], experiments: [experiment] }, 0o644);
  assert.equal(output.status, 1);
  assert.equal(output.stdout, '');
  assert.match(output.stderr, /RESEARCH_HISTORY_INVALID/);
});

test('Codex buy and sell opinions and a failure leave the same offline order draft', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-06T14:00:00Z') });
  const directory = mkdtempSync(join(tmpdir(), 'trading-research-order-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'draft.json');
  writeFileSync(
    file,
    JSON.stringify({
      symbol: 'DEMO',
      market: 'US',
      listingMarket: 'NASDAQ',
      side: 'BUY',
      orderType: 'MARKET',
      amount: '25.50',
      currency: 'USD',
      tradeDate: '2026-11-06',
      session: 'regularMarket',
      expiresAt: '2026-11-06T14:30:00Z',
      sessions: {
        version: 1,
        status: 'success',
        data: [
          {
            today: {
              date: '2026-11-06',
              regularMarket: {
                startTime: '2026-11-06T14:30:00Z',
                endTime: '2026-11-06T21:00:00Z',
              },
            },
          },
        ],
        source: {
          provider: 'tossinvest',
          endpoint: '/api/v1/market-calendar/US',
          date: '2026-11-06',
          dateTimeZone: 'America/New_York',
        },
      },
    }),
    { mode: 0o600 },
  );
  const initial = orderDraft(file, []);
  assert.equal(initial.data[0].amount, '25.50');
  assert.equal(initial.data[0].side, 'BUY');
  for (const proposedSide of ['BUY', 'SELL']) {
    const response = await research.requestResearch('codex', () => ({ proposedSide }));
    assert.equal(response.proposedSide, proposedSide);
    assert.deepEqual(orderDraft(file, []), initial);
  }
  await assert.rejects(
    research.requestResearch('codex', () => {
      throw new Error('synthetic AI timeout');
    }),
    /synthetic AI timeout/,
  );
  assert.deepEqual(orderDraft(file, []), initial);
});
