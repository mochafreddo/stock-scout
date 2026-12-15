import assert from 'node:assert/strict';
import test from 'node:test';
import { allocatePortfolio } from '../scripts/trading-portfolio.ts';

const account = {
  cashKrw: 0n,
  cashUsdCents: 100_000n,
  availableUsdCents: 100_000n,
  krwPerUsdHundredths: 130_000n,
  holdings: [],
  reservations: [],
  triggeredConditions: [],
};

const signal = (listingId, score = 1) => ({ listingId, score });

test('ranks simultaneous signals by score then fixed listing ID and funds only five', () => {
  const signals = ['F', 'E', 'D', 'C', 'B', 'A'].map((id) => signal(id, id === 'F' ? 2 : 1));
  const result = allocatePortfolio(account, signals, 0n);
  assert.deepEqual(
    result.allocations,
    ['F', 'A', 'B', 'C', 'D'].map((listingId) => ({
      listingId,
      amountUsdCents: 16_000n,
      feeUsdCents: 0n,
    })),
  );
  assert.deepEqual(result.excluded, [{ listingId: 'E', reason: 'listing_limit' }]);
  assert.equal(result.remainingUsdCents, 20_000n);
  assert.deepEqual(allocatePortfolio(account, signals.toReversed(), 0n), result);
});

test('rounds fees up to cents and leaves at least 20% cash after all five purchases', () => {
  const signals = ['A', 'B', 'C', 'D', 'E'].map((id) => signal(id));
  const result = allocatePortfolio(account, signals, 10n);
  assert.deepEqual(result.allocations.at(-1), {
    listingId: 'E',
    amountUsdCents: 15_920n,
    feeUsdCents: 16n,
  });
  assert.equal(result.remainingUsdCents, 20_000n);
  const oddCent = allocatePortfolio({ ...account, cashUsdCents: 100_001n }, signals, 10n);
  assert.equal(oddCent.remainingUsdCents, 20_001n);
});

test('values KRW without exchanging it or spending unavailable USD', () => {
  const mixed = {
    ...account,
    cashKrw: 650_125n,
    cashUsdCents: 50_000n,
    availableUsdCents: 16_002n,
    krwPerUsdHundredths: 130_025n,
  };
  const result = allocatePortfolio(mixed, [signal('A'), signal('B'), signal('C')], 0n);
  assert.deepEqual(result.allocations, [
    { listingId: 'A', amountUsdCents: 16_000n, feeUsdCents: 0n },
    { listingId: 'B', amountUsdCents: 2n, feeUsdCents: 0n },
  ]);
  assert.equal(result.remainingKrw, 650_125n);
  assert.equal(result.remainingUsdCents, 33_998n);
  assert.equal(result.availableUsdCents, 0n);
  assert.deepEqual(result.excluded, [{ listingId: 'C', reason: 'insufficient_usd' }]);
  const oneCent = allocatePortfolio({ ...mixed, availableUsdCents: 1n }, [signal('A')], 1n);
  assert.deepEqual(oneCent.allocations, []);
  assert.equal(oneCent.availableUsdCents, 1n);
});

const usd = (listingId, value) => ({ listingId, currency: 'USD', value });
const krw = (listingId, value) => ({ listingId, currency: 'KRW', value });

test('counts mixed lots once per listing and adds only on a new signal below target', () => {
  const held = {
    ...account,
    cashUsdCents: 44_000n,
    availableUsdCents: 44_000n,
    holdings: [
      usd('A', 4_000n),
      usd('A', 6_000n),
      usd('B', 16_000n),
      usd('C', 20_000n),
      krw('D', 130_000n),
    ],
  };
  const idle = allocatePortfolio(held, [], 0n);
  assert.deepEqual(idle.allocations, []);
  assert.equal(idle.remainingUsdCents, 44_000n);
  assert.equal(idle.equityKrwE4, 13_000_000_000n);
  const result = allocatePortfolio(
    held,
    ['A', 'B', 'C', 'E', 'F'].map((id) => signal(id)),
    0n,
  );
  assert.deepEqual(result.allocations, [
    { listingId: 'A', amountUsdCents: 6_000n, feeUsdCents: 0n },
    { listingId: 'E', amountUsdCents: 16_000n, feeUsdCents: 0n },
  ]);
  assert.deepEqual(result.excluded, [
    { listingId: 'B', reason: 'target_reached' },
    { listingId: 'C', reason: 'listing_cap' },
    { listingId: 'F', reason: 'listing_limit' },
  ]);
  assert.equal(result.remainingUsdCents, 22_000n);
});

test('reserves only outstanding principal and fees after a partial fill, net of provider holds', () => {
  const partial = {
    ...account,
    cashUsdCents: 94_000n,
    availableUsdCents: 17_005n,
    holdings: [usd('A', 6_000n)],
    reservations: [
      { ...usd('A', 8_000n), kind: 'order', id: 'partial', fee: 5n, deductedFromAvailable: true },
      {
        ...usd('B', 10_000n),
        kind: 'condition',
        id: 'waiting',
        fee: 5n,
        deductedFromAvailable: false,
      },
    ],
  };
  const result = allocatePortfolio(partial, [signal('A'), signal('C')], 0n);
  assert.deepEqual(result.allocations, [
    { listingId: 'A', amountUsdCents: 2_000n, feeUsdCents: 0n },
    { listingId: 'C', amountUsdCents: 5_000n, feeUsdCents: 0n },
  ]);
  assert.equal(result.equityKrwE4, 13_000_000_000n);
  assert.equal(result.remainingUsdCents, 68_990n);
  assert.equal(result.availableUsdCents, 0n);
});

test('replaces a triggered condition with the linked order, blocking all buys on an uncertain link', () => {
  const condition = {
    ...usd('X', 16_000n),
    kind: 'condition',
    id: 'trigger',
    fee: 10n,
    deductedFromAvailable: false,
  };
  const order = {
    ...usd('X', 4_000n),
    kind: 'order',
    id: 'real',
    fee: 3n,
    deductedFromAvailable: true,
  };
  const partial = {
    ...account,
    cashUsdCents: 88_000n,
    availableUsdCents: 83_997n,
    holdings: [usd('X', 12_000n)],
    reservations: [condition, order],
  };
  const signals = [signal('A'), signal('B')];
  const link = { conditionId: 'trigger', orderId: 'real', listingId: 'X' };
  const linked = allocatePortfolio({ ...partial, triggeredConditions: [link] }, signals, 0n);
  assert.equal(linked.remainingUsdCents, 51_997n);
  assert.equal(linked.availableUsdCents, 51_997n);
  for (const bad of [
    { ...link, orderId: null },
    { ...link, orderId: 'missing' },
    { ...link, listingId: 'Y' },
  ]) {
    const blocked = allocatePortfolio({ ...partial, triggeredConditions: [bad] }, signals, 0n);
    assert.deepEqual(blocked.allocations, []);
    assert.deepEqual(blocked.excluded, [
      { listingId: 'A', reason: 'unresolved_condition' },
      { listingId: 'B', reason: 'unresolved_condition' },
    ]);
    assert.equal(blocked.remainingUsdCents, null);
    assert.equal(blocked.availableUsdCents, null);
  }
});

test('a completed triggered order keeps the fill but frees its slot when no shares remain', () => {
  const filled = {
    ...account,
    cashUsdCents: 36_000n,
    availableUsdCents: 36_000n,
    holdings: ['A', 'B', 'C', 'D'].map((id) => usd(id, 16_000n)),
    reservations: [
      { ...usd('X', 0n), kind: 'order', id: 'done', fee: 0n, deductedFromAvailable: true },
    ],
    triggeredConditions: [{ conditionId: 'old', orderId: 'done', listingId: 'X' }],
  };
  const result = allocatePortfolio(filled, [signal('E')], 0n);
  assert.deepEqual(result.allocations, [
    { listingId: 'E', amountUsdCents: 16_000n, feeUsdCents: 0n },
  ]);
  assert.equal(result.remainingUsdCents, 20_000n);
});

test('rejects invalid valuations, fees and scores before they can create buying power or affect ranking', () => {
  const buy = [signal('A')];
  for (const change of [
    { cashKrw: -1n },
    { cashUsdCents: -1n },
    { availableUsdCents: -1n },
    { krwPerUsdHundredths: 0n },
    { holdings: [usd('A', -100n)] },
    {
      reservations: [
        { ...usd('A', 100n), kind: 'order', id: 'bad', fee: -1n, deductedFromAvailable: true },
      ],
    },
  ])
    assert.throws(() => allocatePortfolio({ ...account, ...change }, buy, 0n), RangeError);
  assert.throws(() => allocatePortfolio(account, buy, -1n), RangeError);
  assert.throws(() => allocatePortfolio(account, [signal('A', Number.NaN)], 0n), RangeError);
  assert.throws(() => allocatePortfolio(account, [signal('')], 0n), RangeError);
});

test('does not resolve ambiguous order evidence by input order', () => {
  const order = {
    ...usd('A', 5_000n),
    kind: 'order',
    id: 'o1',
    fee: 1n,
    deductedFromAvailable: false,
  };
  const link = { conditionId: 'c1', orderId: 'o1', listingId: 'A' };
  const duplicate = allocatePortfolio(
    { ...account, reservations: [order, order], triggeredConditions: [link, link] },
    [],
    0n,
  );
  assert.equal(duplicate.remainingUsdCents, 94_999n);
  for (const conflict of [
    { reservations: [order, { ...order, value: 2_000n }], triggeredConditions: [link] },
    {
      reservations: [order, { ...order, id: 'o2' }],
      triggeredConditions: [link, { ...link, orderId: 'o2' }],
    },
    { reservations: [order], triggeredConditions: [link, { ...link, conditionId: 'c2' }] },
  ]) {
    const blocked = allocatePortfolio({ ...account, ...conflict }, [signal('B')], 0n);
    assert.deepEqual(blocked.allocations, []);
    assert.equal(blocked.availableUsdCents, null);
  }
});

test('does not fund a KRW reservation with USD and reports the shortfall even without signals', () => {
  const short = {
    ...account,
    cashKrw: 50_000n,
    reservations: [
      { ...krw('K', 50_000n), kind: 'order', id: 'kr', fee: 1n, deductedFromAvailable: false },
    ],
  };
  const blocked = allocatePortfolio(short, [signal('A')], 0n);
  assert.deepEqual(blocked.allocations, []);
  assert.equal(blocked.blockedReason, 'reservation_shortfall');
  assert.equal(allocatePortfolio(short, [], 0n).blockedReason, 'reservation_shortfall');
  const exact = allocatePortfolio({ ...short, cashKrw: 50_001n }, [signal('A')], 0n);
  assert.equal(exact.remainingKrw, 0n);
  assert.equal(exact.allocations.length, 1);
});

test('existing excess exposure cannot force a sale or consume the cash floor', () => {
  for (const held of [80_000n, 80_001n]) {
    const cash = 100_000n - held;
    const result = allocatePortfolio(
      { ...account, cashUsdCents: cash, availableUsdCents: cash, holdings: [usd('A', held)] },
      [signal('A'), signal('B')],
      0n,
    );
    assert.deepEqual(result.allocations, []);
    assert.deepEqual(result.excluded, [
      { listingId: 'A', reason: 'listing_cap' },
      { listingId: 'B', reason: 'cash_floor' },
    ]);
    assert.equal(result.remainingUsdCents, cash);
    assert.equal(result.availableUsdCents, cash);
  }
});

test('preserves a single cent beyond Number precision at the cash floor', () => {
  const cash = 9_007_199_254_741_001n;
  const result = allocatePortfolio(
    { ...account, cashUsdCents: cash, availableUsdCents: cash },
    ['A', 'B', 'C', 'D', 'E'].map((id) => signal(id)),
    0n,
  );
  assert.equal(result.allocations.at(-1).amountUsdCents, 1_441_151_880_758_560n);
  assert.equal(result.remainingUsdCents, 1_801_439_850_948_201n);
});

test('a repeated signal yields one decision for the listing at its highest score', () => {
  const signals = [signal('A', 1), signal('B', 2), signal('A', 3)];
  const result = allocatePortfolio(account, signals, 0n);
  assert.deepEqual(
    result.allocations.map(({ listingId }) => listingId),
    ['A', 'B'],
  );
  assert.deepEqual(result.excluded, []);
});

test('unknown contenders can consume cash or the last slot but never receive funds', () => {
  const signals = [{ ...signal('A'), uncertainListingIds: ['X'] }];
  const allocate = (changes) => allocatePortfolio({ ...account, ...changes }, signals, 5n);
  assert.equal(allocate({}).allocations[0].amountUsdCents, 16000n);
  for (const changes of [
    { availableUsdCents: 32015n },
    {
      holdings: ['B', 'C', 'D', 'E'].map((listingId) => ({
        listingId,
        currency: 'USD',
        value: 100n,
      })),
    },
  ]) {
    const result = allocate(changes);
    assert.deepEqual(result.allocations, []);
    assert.deepEqual(result.excluded, [{ listingId: 'A', reason: 'allocation_unconfirmed' }]);
    assert.equal(result.remainingUsdCents, 100000n);
  }
  assert.equal(allocate({ availableUsdCents: 32016n }).allocations[0].amountUsdCents, 16000n);
});

test('US_ETC holdings still consume the five listing slots', () => {
  const holdings = ['A', 'B', 'C', 'D', 'E'].map((id) => usd(`US_ETC:${id}`, 1000n));
  const result = allocatePortfolio({ ...account, holdings }, [signal('NYSE:F')], 0n);
  assert.deepEqual(result.excluded, [{ listingId: 'NYSE:F', reason: 'listing_limit' }]);
  assert.deepEqual(result.allocations, []);
});

test('a reserved peer competes only for its remaining cent and fee, without another slot', () => {
  const holdings = [usd('X', 14999n), usd('B', 1n), usd('C', 1n), usd('D', 1n)];
  const reservation = {
    ...usd('X', 1000n),
    kind: 'order',
    id: 'x',
    fee: 1n,
    deductedFromAvailable: true,
  };
  const allocate = (availableUsdCents) =>
    allocatePortfolio(
      {
        ...account,
        holdings,
        cashUsdCents: 84998n,
        availableUsdCents,
        reservations: [reservation, reservation],
      },
      [{ ...signal('A'), uncertainListingIds: ['X', 'X'] }],
      5n,
    );
  assert.deepEqual(allocate(16009n).allocations, []);
  assert.deepEqual(allocate(16009n).excluded, [
    { listingId: 'A', reason: 'allocation_unconfirmed' },
  ]);
  assert.equal(allocate(16010n).allocations[0].amountUsdCents, 16000n);
  reservation.value++;
  assert.equal(allocate(16008n).allocations[0].amountUsdCents, 16000n);
});

test('the last slot can change hands while a lower top-up stays identical at the cash floor', () => {
  const holdings = [usd('B', 10000n), usd('C', 20000n), usd('D', 20000n), usd('E', 8000n)];
  const signals = [{ ...signal('A', 2), uncertainListingIds: ['X', 'Y'] }, signal('B')];
  const allocate = () =>
    allocatePortfolio({ ...account, holdings, cashUsdCents: 42000n }, signals, 0n);
  assert.deepEqual(allocate().allocations, [
    { listingId: 'B', amountUsdCents: 6000n, feeUsdCents: 0n },
  ]);
  assert.deepEqual(allocate().excluded, [{ listingId: 'A', reason: 'allocation_unconfirmed' }]);
  assert.equal(allocate().remainingUsdCents, 36000n);
  holdings[3].value += 10n;
  assert.deepEqual(allocate().allocations, []);
});
