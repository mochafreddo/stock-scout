import { isDeepStrictEqual } from 'node:util';
import { positiveDecimal } from './toss-values.ts';

type Position = { listingId: string; currency: 'KRW' | 'USD'; value: bigint };
type BuyReservation = Position & {
  kind: 'order' | 'condition';
  id: string;
  fee: bigint;
  deductedFromAvailable: boolean;
};

/**
 * One reconciled snapshot. Cash and holdings include fills, before open buy reservations.
 * Position values and fees use won or USD cents. Reserve only outstanding principal and
 * unpaid fees. Mark a hold deducted when availableUsdCents already excludes its full cost.
 * Each triggered condition references its ordinary order, even at zero remaining principal.
 */
export type PortfolioAccount = {
  cashKrw: bigint;
  cashUsdCents: bigint;
  availableUsdCents: bigint;
  krwPerUsdHundredths: bigint;
  holdings: readonly Position[];
  reservations: readonly BuyReservation[];
  triggeredConditions: readonly {
    conditionId: string;
    orderId: string | null;
    listingId: string;
  }[];
};

export type BuySignal = {
  listingId: string;
  score: number;
  uncertainListingIds?: readonly string[];
};

export function withDisputedBuys(signal: BuySignal, disputed: readonly string[]): BuySignal {
  if (!disputed.length) return signal;
  return { ...signal, uncertainListingIds: [...(signal.uncertainListingIds ?? []), ...disputed] };
}

function rankedListings(signals: readonly BuySignal[]) {
  for (const signal of signals) {
    if (!signal.listingId.trim() || !Number.isFinite(signal.score))
      throw new RangeError('Invalid buy signal');
  }
  const ranked = signals.toSorted((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (a.listingId === b.listingId) return 0;
    return a.listingId < b.listingId ? -1 : 1;
  });
  return new Set(ranked.map((signal) => signal.listingId));
}

function activeReservations(account: PortfolioAccount) {
  const orders = new Map<string, BuyReservation>();
  const conditions = new Map<string, BuyReservation>();
  for (const row of account.reservations) {
    if (row.fee < 0n || !row.id.trim()) throw new RangeError('Invalid reservation');
    const byId = row.kind === 'order' ? orders : conditions;
    if (byId.has(row.id) && !isDeepStrictEqual(byId.get(row.id), row))
      return 'conflicting_reservation';
    byId.set(row.id, row);
  }
  const linked = new Map<string, string>();
  const matched = new Set<string>();
  for (const { conditionId, orderId, listingId } of account.triggeredConditions) {
    if (!orderId || !conditionId.trim()) return 'unresolved_condition';
    const order = orders.get(orderId);
    const condition = conditions.get(conditionId);
    if (!order || order.listingId !== listingId) return 'unresolved_condition';
    if (condition && (condition.listingId !== listingId || condition.currency !== order.currency))
      return 'unresolved_condition';
    if (linked.get(conditionId) === orderId) continue;
    if (linked.has(conditionId) || matched.has(orderId)) return 'unresolved_condition';
    linked.set(conditionId, orderId);
    matched.add(orderId);
    conditions.delete(conditionId);
  }
  return [...orders.values(), ...conditions.values()];
}

/**
 * Size new USD buys against pre-allocation equity in ten-thousandths of a won.
 * Round fees up to cents. Remaining balances are net of reservations and proposed buys.
 */
export function allocatePortfolio(
  account: PortfolioAccount,
  signals: readonly BuySignal[],
  feeBps: bigint,
) {
  if (
    account.cashKrw < 0n ||
    account.cashUsdCents < 0n ||
    account.availableUsdCents < 0n ||
    account.krwPerUsdHundredths <= 0n ||
    feeBps < 0n
  )
    throw new RangeError('Invalid portfolio cash, exchange rate or fee');
  const listingIds = rankedListings(signals);
  const competitors = new Set<string>();
  const seenGroups = new Set<readonly string[]>();
  for (const { uncertainListingIds } of signals) {
    if (uncertainListingIds && !seenGroups.has(uncertainListingIds)) {
      seenGroups.add(uncertainListingIds);
      for (const id of uncertainListingIds) competitors.add(id);
    }
  }
  const allocations: { listingId: string; amountUsdCents: bigint; feeUsdCents: bigint }[] = [];
  const excluded: { listingId: string; reason: string }[] = [];

  const centKrwE4 = account.krwPerUsdHundredths;
  let remainingKrw = account.cashKrw;
  let remainingUsdCents = account.cashUsdCents;
  let availableUsdCents = account.availableUsdCents;
  const exposure = new Map<string, bigint>();
  let equityKrwE4 = remainingKrw * 10000n + remainingUsdCents * centKrwE4;
  function addExposure({ listingId, currency, value }: Position) {
    if (value < 0n || !listingId.trim()) throw new RangeError('Invalid position');
    if (value === 0n) return 0n;
    const amount = value * (currency === 'KRW' ? 10000n : centKrwE4);
    exposure.set(listingId, (exposure.get(listingId) ?? 0n) + amount);
    return amount;
  }
  for (const holding of account.holdings) equityKrwE4 += addExposure(holding);

  function block(blockedReason: string) {
    for (const listingId of listingIds) excluded.push({ listingId, reason: blockedReason });
    return {
      blockedReason,
      allocations,
      excluded,
      equityKrwE4,
      remainingKrw: null,
      remainingUsdCents: null,
      availableUsdCents: null,
    };
  }
  const reservations = activeReservations(account);
  if (typeof reservations === 'string') return block(reservations);
  for (const reservation of reservations) {
    addExposure(reservation);
    const cost = reservation.value + reservation.fee;
    if (reservation.currency === 'KRW') {
      remainingKrw -= cost;
    } else {
      remainingUsdCents -= cost;
      if (!reservation.deductedFromAvailable) availableUsdCents -= cost;
    }
  }
  if (remainingKrw < 0n || remainingUsdCents < 0n) return block('reservation_shortfall');
  if (availableUsdCents > remainingUsdCents) availableUsdCents = remainingUsdCents;
  if (availableUsdCents < 0n) availableUsdCents = 0n;

  const cashKrwE4 = remainingKrw * 10000n + remainingUsdCents * centKrwE4;
  let cashBudget = (cashKrwE4 * 100n - equityKrwE4 * 20n) / (100n * centKrwE4);
  const fee = (amount: bigint) => tradingFeeCents(amount, feeBps);
  const targetFor = (current: bigint) => (equityKrwE4 * 16n - current * 100n) / (100n * centKrwE4);
  const maxTarget = targetFor(0n);
  const newCost = maxTarget + fee(maxTarget);
  let newPeers = 0;
  let topUpCost = 0n;
  for (const id of competitors) {
    if (!id.trim() || listingIds.has(id)) return block('allocation_unconfirmed');
    const target = targetFor(exposure.get(id) ?? 0n);
    if (target <= 0n) continue;
    if (!exposure.has(id)) newPeers++;
    else topUpCost += target + fee(target);
  }

  for (const listingId of listingIds) {
    const current = exposure.get(listingId) ?? 0n;
    if (!current && exposure.size >= 5) {
      excluded.push({ listingId, reason: 'listing_limit' });
      continue;
    }
    const target = targetFor(current);
    if (target <= 0n) {
      excluded.push({
        listingId,
        reason: current * 100n >= equityKrwE4 * 20n ? 'listing_cap' : 'target_reached',
      });
      continue;
    }
    const budget = availableUsdCents < cashBudget ? availableUsdCents : cashBudget;
    const affordable = (budget * 10000n) / (10000n + feeBps);
    if (affordable <= 0n) {
      excluded.push({
        listingId,
        reason: availableUsdCents < cashBudget ? 'insufficient_usd' : 'cash_floor',
      });
      continue;
    }
    const amountUsdCents = affordable < target ? affordable : target;
    const feeUsdCents = fee(amountUsdCents);
    const cost = amountUsdCents + feeUsdCents;
    const slots = Math.max(0, 5 - exposure.size);
    const peerCost = topUpCost + BigInt(Math.min(slots, newPeers)) * newCost;
    if ((!current && newPeers >= slots) || cost + peerCost > budget) {
      if (current) topUpCost += cost;
      else newPeers++;
      excluded.push({ listingId, reason: 'allocation_unconfirmed' });
      continue;
    }
    allocations.push({ listingId, amountUsdCents, feeUsdCents });
    exposure.set(listingId, current + amountUsdCents * centKrwE4);
    remainingUsdCents -= cost;
    availableUsdCents -= cost;
    cashBudget -= cost;
  }
  return {
    blockedReason: null,
    allocations,
    excluded,
    equityKrwE4,
    remainingKrw,
    remainingUsdCents,
    availableUsdCents,
  };
}

export function usdCentsPerMicroshare(price: string, slippage: number) {
  if (!positiveDecimal(price)) throw new RangeError('Invalid price');
  const [whole, fraction = ''] = price.split('.');
  return {
    numerator: BigInt(whole + fraction) * BigInt(10000 + slippage),
    denominator: 10n ** BigInt(fraction.length) * 10000n * 10000n,
  };
}

export function tradingFeeCents(amount: bigint, feeBps: bigint) {
  return (amount * feeBps + 9999n) / 10000n;
}
