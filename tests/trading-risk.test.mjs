import assert from 'node:assert/strict';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { simulateTradingRisk } from '../scripts/trading-risk.ts';

const scope = { accountId: 'paper', strategyVersion: 'v1', initialKrw: 1000n };
const cash = (cashKrw) => ({
  cashKrw,
  cashUsdCents: 0n,
  availableUsdCents: 0n,
  krwPerUsdHundredths: 100_000n,
  holdings: [],
  reservations: [],
  triggeredConditions: [],
});
function day(date, krw, extra = {}) {
  return { date, accountId: 'paper', account: cash(krw), flows: [], ...extra };
}

test('daily account losses trigger inclusive warning, buy stop and strategy stop thresholds', () => {
  for (const [krw, stage] of [
    [901n, 0],
    [900n, 10],
    [899n, 10],
    [801n, 10],
    [800n, 20],
    [799n, 20],
    [701n, 20],
    [700n, 30],
    [699n, 30],
  ]) {
    const result = simulateTradingRisk(scope, [day('2026-01-02', krw)]);
    assert.equal(result.stage, stage);
    assert.equal(result.canBuy, stage < 20);
    assert.equal(result.canSell, stage < 30);
  }
});

test('links returns across cash and securities transfers, leaving FX gains in the account', () => {
  const result = simulateTradingRisk(scope, [
    day('2026-01-02', 0n, {
      flows: [
        { kind: 'cash', beforeKrwE4: 12_000_000n, amountKrwE4: 8_000_000n },
        { kind: 'securities', beforeKrwE4: 20_000_000n, amountKrwE4: -10_000_000n },
      ],
      account: {
        ...cash(0n),
        cashUsdCents: 50n,
        holdings: [{ listingId: 'US:A', currency: 'USD', value: 50n }],
      },
    }),
    day('2026-01-05', 0n, {
      account: {
        ...cash(0n),
        cashUsdCents: 50n,
        holdings: [{ listingId: 'US:A', currency: 'USD', value: 50n }],
        krwPerUsdHundredths: 110_001n,
      },
    }),
  ]);
  assert.equal(result.pnlKrwE4, 3_000_100n);
  assert.deepEqual(result.wealthIndex, { numerator: 330003n, denominator: 250000n });
  assert.equal(result.stage, 0);
});

test('the stricter peak loss wins even when a transfer changes the denominator', () => {
  const peak = day('2026-01-02', 1200n);
  const reduced = simulateTradingRisk(scope, [
    peak,
    day('2026-01-05', 350n, {
      flows: [{ kind: 'securities', beforeKrwE4: 12_000_000n, amountKrwE4: -7_000_000n }],
    }),
  ]);
  assert.equal(reduced.stage, 30);
  assert.deepEqual(reduced.drawdown, { numerator: 3n, denominator: 10n });
  assert.equal(reduced.lossKrwE4, 1_500_000n);
  const increased = simulateTradingRisk(scope, [
    peak,
    day('2026-01-05', 1800n, {
      flows: [{ kind: 'cash', beforeKrwE4: 12_000_000n, amountKrwE4: 8_000_000n }],
    }),
  ]);
  assert.equal(increased.stage, 20);
  assert.deepEqual(increased.drawdown, { numerator: 1n, denominator: 10n });
  assert.equal(increased.lossKrwE4, 2_000_000n);
});

test('a daily replay after restart clears warnings only and retains the worst stop through deposits and rebounds', () => {
  for (const [krw, expected] of [
    [900n, 0],
    [800n, 20],
    [700n, 30],
  ]) {
    const stop = simulateTradingRisk(scope, [day('2026-01-02', krw)]);
    using dir = mkdtempDisposableSync(join(tmpdir(), 'paper-risk-'));
    const path = join(dir.path, 'journal.json');
    writeFileSync(path, JSON.stringify(stop.journal), { mode: 0o600, flag: 'wx', flush: true });
    const restarted = simulateTradingRisk(
      scope,
      [
        day('2026-01-05', krw + 1000n, {
          flows: [{ kind: 'cash', beforeKrwE4: krw * 10000n, amountKrwE4: 10_000_000n }],
        }),
      ],
      JSON.parse(readFileSync(path, 'utf8')),
    );
    assert.equal(restarted.stage, stop.stage);
    const partial = simulateTradingRisk(scope, [day('2026-01-06', 2100n)], restarted.journal);
    assert.equal(partial.currentStage, krw === 700n ? 10 : 0);
    assert.equal(partial.stage, expected);
    const recovered = simulateTradingRisk(scope, [day('2026-01-06', 2500n)], restarted.journal);
    assert.equal(recovered.stage, expected);
    assert.equal(recovered.currentStage, 0);
    assert.equal(recovered.history.length, 3);
    assert.equal(recovered.history[0].stage, stop.stage);
    assert.throws(() =>
      simulateTradingRisk(
        { ...scope, initialKrw: 2000n },
        [day('2026-01-06', 2100n)],
        restarted.journal,
      ),
    );
    assert.throws(() => simulateTradingRisk(scope, [day('2026-01-02', 1000n)], restarted.journal));
  }
});

test('a stop permits only an independently confirmed, unaffected preapproved risk reduction', () => {
  const sale = {
    accountId: 'paper',
    strategyVersion: 'v1',
    date: '2026-01-02',
    preapproved: true,
    riskReducing: true,
    unaffected: true,
    orders: true,
    fills: true,
    holdings: true,
    price: true,
  };
  for (const stage of [20, 30]) {
    const close = day('2026-01-02', stage === 30 ? 700n : 800n);
    const result = simulateTradingRisk(scope, [close], undefined, sale);
    assert.equal(result.canSell, stage === 20);
    assert.equal(result.canReduceRisk, true);
    assert.equal(simulateTradingRisk(scope, [close]).canReduceRisk, false);
    for (const mismatch of [
      { date: '2026-01-01' },
      { accountId: 'other' },
      { strategyVersion: 'v0' },
    ]) {
      assert.equal(
        simulateTradingRisk(scope, [close], undefined, { ...sale, ...mismatch }).canReduceRisk,
        false,
      );
    }
    for (const key of Object.keys(sale)) {
      const missing = { ...sale, [key]: undefined };
      assert.equal(
        simulateTradingRisk(scope, [close], undefined, missing).canReduceRisk,
        false,
        key,
      );
    }
  }
});

test('incomplete days block buys, never erase prior stops and must be reconciled before advancing', () => {
  const prior = simulateTradingRisk(scope, [day('2026-01-02', 800n)]).journal;
  for (const missing of [
    { account: null },
    { flows: null },
    {
      account: {
        ...cash(1000n),
        triggeredConditions: [{ conditionId: 'x', orderId: null, listingId: 'A' }],
      },
    },
  ]) {
    const held = simulateTradingRisk(scope, [day('2026-01-05', 1000n, missing)], prior);
    assert.equal(held.stage, 20);
    assert.equal(held.canBuy, false);
    assert.equal(held.canSell, false);
    assert.equal(held.canReduceRisk, false);
    assert.ok(held.blockedReason);
    assert.throws(() => simulateTradingRisk(scope, [day('2026-01-06', 1000n)], held.journal));
    assert.equal(simulateTradingRisk(scope, [day('2026-01-05', 1000n)], held.journal).stage, 20);
  }
  const close = day('2026-01-06', 1200n);
  for (const invalid of ['', null, 123, -1]) {
    const corrupt = structuredClone(prior);
    corrupt.entries[0].equityKrwE4 = invalid;
    assert.throws(() => simulateTradingRisk(scope, [close], corrupt));
  }
  assert.equal(simulateTradingRisk(scope, []).canBuy, false);
  assert.throws(() =>
    simulateTradingRisk(scope, [day('2026-01-02', 1000n, { accountId: 'another' })]),
  );
  assert.throws(() =>
    simulateTradingRisk(scope, [
      day('2026-01-02', 1000n, {
        flows: [{ kind: 'cash', beforeKrwE4: 10000n, amountKrwE4: -20000n }],
      }),
    ]),
  );
});

function approval(stage, changes = {}) {
  return {
    accountId: 'paper',
    strategyVersion: 'v1',
    date: '2026-01-05',
    stage,
    userApproved: true,
    causeReviewed: stage === 20,
    validityReviewed: stage === 20,
    revalidated: stage === 30,
    ...changes,
  };
}

test('only a current scoped approval after the required review can release a recovered stop', () => {
  for (const stage of [20, 30]) {
    const stopped = day('2026-01-02', stage === 20 ? 750n : 700n);
    const check = (changes) =>
      simulateTradingRisk(scope, [
        stopped,
        day('2026-01-05', 900n, { review: approval(stage, changes) }),
      ]);
    const resumed = check({});
    assert.equal(resumed.stage, 10);
    assert.equal(resumed.canBuy, true);
    assert.equal(resumed.history[1].reviewResult, 'resumed');
    const required =
      stage === 20
        ? [{ causeReviewed: false }, { validityReviewed: false }]
        : [{ revalidated: false }];
    for (const changes of [
      ...required,
      { userApproved: false },
      { date: '2026-01-02' },
      { accountId: 'wrong' },
      { strategyVersion: 'v0' },
      { stage: 10 },
    ]) {
      assert.equal(check(changes).stage, stage);
      assert.equal(check(changes).history[1].reviewResult, 'denied');
    }
  }
});

test('reset at a breached limit requires revalidation, an explicit new basis and both approved limits without rewriting old losses', () => {
  for (const [stage, krw] of [
    [20, 750n],
    [30, 700n],
  ]) {
    const reset = {
      basisKrwE4: String(krw * 10000n),
      drawdownPercent: [10, 20, 30],
      lossKrwE4: ['1000000', '2000000', '3000000'],
    };
    const check = (changes) =>
      simulateTradingRisk(scope, [
        day('2026-01-02', krw),
        day('2026-01-05', krw, {
          review: approval(stage, { revalidated: true, reset, ...changes }),
        }),
      ]);
    for (const changes of [
      { reset: undefined },
      { userApproved: false },
      { revalidated: false },
      { reset: { ...reset, basisKrwE4: '10000000' } },
      { reset: { ...reset, drawdownPercent: undefined } },
      { reset: { ...reset, lossKrwE4: undefined } },
      { reset: { ...reset, lossKrwE4: ['1000000', '2500000', '3000000'] } },
    ]) {
      assert.equal(check(changes).stage, stage);
    }
    const restarted = check({});
    assert.equal(restarted.stage, 0);
    assert.equal(restarted.canBuy, true);
    assert.equal(restarted.history[1].reviewResult, 'reset');
    assert.equal(restarted.history[1].currentStage, stage);
    const next = simulateTradingRisk(
      scope,
      [day('2026-01-06', krw - 50n)],
      JSON.parse(JSON.stringify(restarted.journal)),
    );
    assert.equal(next.stage, 0);
    assert.equal(next.lossKrwE4, 500000n);
    assert.equal(next.lifetime.lossKrwE4, stage === 20 ? 3_000_000n : 3_500_000n);
    assert.equal(next.lifetime.unrecoveredSince, '2026-01-02');
    assert.equal(next.history[0].stage, stage);
    assert.equal(next.history[1].reviewResult, 'reset');
    const recovered = simulateTradingRisk(scope, [day('2026-01-07', 1000n)], next.journal);
    assert.equal(recovered.lifetime.unrecoveredSince, null);
    assert.equal(recovered.history[2].lifetime.lossKrwE4, next.lifetime.lossKrwE4);
  }
});

test('volatility needs sixty valid daily returns and a validated cap and only warns', () => {
  const sessions = Array.from({ length: 60 }, (_, i) =>
    day(
      new Date(Date.UTC(2026, 0, 5, i * 24 + Math.floor(i / 5) * 48)).toISOString().slice(0, 10),
      i % 2 === 0 ? 1010n : 1000n,
    ),
  );
  sessions[0].flows = [
    { kind: 'cash', beforeKrwE4: 10000000n, amountKrwE4: 1000000n },
    { kind: 'securities', beforeKrwE4: 11000000n, amountKrwE4: -1000000n },
  ];
  const capped = { ...scope, annualVolatilityLimit: 0.15 };
  assert.equal(simulateTradingRisk(capped, sessions.slice(0, 59)).volatilityWarning, null);
  assert.equal(simulateTradingRisk(scope, sessions).volatilityWarning, null);
  assert.equal(
    simulateTradingRisk({ ...scope, annualVolatilityLimit: 0.17 }, sessions).volatilityWarning,
    false,
  );
  const warning = simulateTradingRisk(capped, sessions);
  assert.equal(warning.volatilityWarning, true);
  assert.equal(warning.stage, 0);
  assert.equal(warning.canBuy, true);
  assert.equal(warning.canSell, true);
});

test('a later edit to the review request cannot rewrite a denial during replay', () => {
  const review = approval(20, { userApproved: false });
  const denied = simulateTradingRisk(scope, [
    day('2026-01-02', 800n),
    day('2026-01-05', 1000n, { review }),
  ]);
  review.userApproved = true;
  const replay = simulateTradingRisk(scope, [day('2026-01-06', 1100n)], denied.journal);
  assert.equal(replay.history[1].reviewResult, 'denied');
  assert.equal(replay.stage, 20);
});

test('a complete withdrawal and a later deposit do not erase a prior loss or create a return on zero capital', () => {
  const flat = simulateTradingRisk(scope, [
    day('2026-01-02', 750n),
    day('2026-01-05', 0n, {
      flows: [{ kind: 'cash', beforeKrwE4: 7_500_000n, amountKrwE4: -7_500_000n }],
    }),
  ]);
  assert.equal(flat.stage, 20);
  assert.equal(flat.lossKrwE4, 2_500_000n);
  const funded = simulateTradingRisk(
    scope,
    [
      day('2026-01-06', 2000n, {
        flows: [{ kind: 'securities', beforeKrwE4: 0n, amountKrwE4: 20_000_000n }],
      }),
    ],
    flat.journal,
  );
  assert.equal(funded.stage, 20);
  assert.deepEqual(funded.drawdown, { numerator: 1n, denominator: 4n });
  assert.throws(() => simulateTradingRisk(scope, [day('2026-01-06', 1n)], flat.journal));
});

test('one ten-thousandth of a won above a boundary does not round into a buy stop', () => {
  for (const [rate, expected] of [
    [129999n, 20],
    [130000n, 20],
    [130001n, 10],
  ]) {
    const result = simulateTradingRisk(scope, [
      day('2026-01-02', 0n, {
        account: { ...cash(787n), cashUsdCents: 1n, krwPerUsdHundredths: rate },
      }),
    ]);
    assert.equal(result.stage, expected);
  }
});

test('pre-transfer valuations set both peaks and latch stops before rebounds and reviews', () => {
  for (const [kind, before, stage] of [
    ['cash', 700n, 30],
    ['securities', 800n, 20],
    ['cash', 900n, 0],
  ]) {
    const result = simulateTradingRisk(scope, [
      day('2026-01-02', 1100n, {
        flows: [{ kind, beforeKrwE4: before * 10000n, amountKrwE4: 1000000n }],
      }),
    ]);
    assert.equal(result.stage, stage);
    assert.equal(result.currentStage, 0);
    assert.equal(result.pnlKrwE4, 0n);
    const journal = JSON.parse(JSON.stringify(result.journal));
    assert.equal(simulateTradingRisk(scope, [], journal).stage, stage);
    if (stage) {
      const resumed = simulateTradingRisk(
        scope,
        [day('2026-01-05', 1100n, { review: approval(stage) })],
        journal,
      );
      assert.equal(resumed.history.at(-1).reviewResult, 'resumed');
      assert.equal(resumed.stage, 0);
    }
  }
  const peak = simulateTradingRisk(scope, [
    day('2026-01-05', 1200n, {
      flows: [
        { kind: 'securities', beforeKrwE4: 12000000n, amountKrwE4: -7000000n },
        { kind: 'cash', beforeKrwE4: 3500000n, amountKrwE4: 7000000n },
      ],
      review: approval(20),
    }),
  ]);
  assert.equal(peak.stage, 30);
  assert.equal(peak.history.at(-1).reviewResult, 'denied');
  assert.equal(peak.pnlKrwE4, 2000000n);
  assert.deepEqual(peak.lifetime.drawdown, { numerator: 1n, denominator: 5n });
  assert.equal(peak.lifetime.lossKrwE4, 0n);
  assert.equal(peak.lifetime.unrecoveredSince, '2026-01-05');
});

test('a pre-deposit profit peak binds the fixed KRW limit even when drawdown only warns', () => {
  const result = simulateTradingRisk(scope, [
    day('2026-01-02', 1800n, {
      flows: [{ kind: 'cash', beforeKrwE4: 12000000n, amountKrwE4: 8000000n }],
    }),
  ]);
  assert.equal(result.stage, 20);
  assert.equal(result.lossKrwE4, 2000000n);
  assert.deepEqual(result.drawdown, { numerator: 1n, denominator: 10n });
  assert.equal(result.lifetime.lossKrwE4, 2000000n);
});
