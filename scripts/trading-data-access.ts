type Evidence = 'confirmed' | 'denied' | 'unconfirmed';
const requiredEvidence = ['access', 'processing', 'coverage'] as const;

export type DataUseEvidence = {
  access?: Evidence;
  processing?: Evidence;
  coverage?: Evidence;
  maxRetentionDays?: number;
  transfer?: Evidence;
};

export const requiredPilotItems = [
  'sample',
  'decisions',
  'fills',
  'balances',
  'valuation',
  'risk',
  'recovery',
] as const;
export const pilotItems = [...requiredPilotItems, 'statistics', 'operations'] as const;
export type PilotItem = (typeof pilotItems)[number];

export type StorageReview = {
  authority: 'personal' | 'provider' | 'denied' | 'unconfirmed';
  purpose: string;
  source: string;
  reason: string;
  environment: string;
  ownerOnly: boolean;
  combinationReviewed: boolean;
  nonReconstructible?: boolean;
  separated?: boolean;
  completeWhen: string;
  neededUntil: number;
  expiresAt: number;
  providerUntil?: number;
};
type StorageRequest = { item: PilotItem; now: number; review?: StorageReview };

export function storageDeadline(review: StorageReview, start: number, maxDays?: number) {
  return Math.min(
    review.expiresAt,
    review.providerUntil === undefined ? Infinity : review.providerUntil,
    maxDays === undefined ? Infinity : start + maxDays * 86400000,
  );
}

function storageBlocker(
  { item, now, review }: StorageRequest,
  retentionDays: number,
  maxDays?: number,
) {
  if (review?.authority === 'denied') return 'denied';
  if (
    !pilotItems.includes(item) ||
    !review ||
    !['personal', 'provider'].includes(review.authority) ||
    ![review.purpose, review.source, review.reason, review.environment, review.completeWhen].every(
      (v) => typeof v === 'string' && v.trim(),
    ) ||
    review.ownerOnly !== true ||
    review.combinationReviewed !== true ||
    (item === 'statistics' && review.nonReconstructible !== true) ||
    (item === 'operations' && review.separated !== true) ||
    ![now, review.neededUntil, review.expiresAt].every(Number.isSafeInteger) ||
    (review.providerUntil !== undefined && !Number.isSafeInteger(review.providerUntil)) ||
    (maxDays !== undefined && (!Number.isSafeInteger(maxDays) || maxDays < 0))
  )
    return 'unconfirmed';
  if (
    now >= review.neededUntil ||
    Math.max(review.neededUntil, now + retentionDays * 86400000) >
      storageDeadline(review, now, maxDays)
  )
    return 'duration_exceeded';
}

type DataUseBlocker =
  | {
      requirement: (typeof requiredEvidence)[number] | 'transfer';
      reason: Exclude<Evidence, 'confirmed'>;
    }
  | { requirement: 'retention'; reason: 'denied' | 'unconfirmed' | 'duration_exceeded' };

export function assessTradingDataUse(
  evidence: DataUseEvidence,
  {
    retentionDays = 0,
    transfer = false,
    storage,
  }: { retentionDays?: number; transfer?: boolean; storage?: StorageRequest } = {},
) {
  requireNonnegativeInteger(retentionDays);
  const blockers: DataUseBlocker[] = [];
  for (const requirement of requiredEvidence) {
    const reason = evidence[requirement] ?? 'unconfirmed';
    if (reason !== 'confirmed') blockers.push({ requirement, reason });
  }
  if (storage !== undefined) {
    const reason = storageBlocker(storage, retentionDays, evidence.maxRetentionDays);
    if (reason) blockers.push({ requirement: 'retention', reason });
  } else if (retentionDays > 0) {
    const { maxRetentionDays } = evidence;
    if (maxRetentionDays === undefined) {
      blockers.push({ requirement: 'retention', reason: 'unconfirmed' });
    } else {
      requireNonnegativeInteger(maxRetentionDays);
      if (retentionDays > maxRetentionDays) {
        blockers.push({ requirement: 'retention', reason: 'duration_exceeded' });
      }
    }
  }
  const transferReason = storage ? 'denied' : (evidence.transfer ?? 'unconfirmed');
  if (transfer && transferReason !== 'confirmed') {
    blockers.push({ requirement: 'transfer', reason: transferReason });
  }
  return { status: blockers.length === 0 ? 'eligible' : 'held', blockers } as const;
}

function requireNonnegativeInteger(value: number) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError('Expected a nonnegative integer');
}

const executionLimits = {
  single: { timeoutMs: 60_000, maxRequests: 10 },
  batch: { timeoutMs: 120_000, maxRequests: 40 },
};

export function assessTradingRequestBudget({
  requiredRequests,
  windowMs,
  otherRequests = 0,
  execution,
}: {
  requiredRequests?: number;
  windowMs: number;
  otherRequests?: number;
  execution?: keyof typeof executionLimits;
}) {
  requireNonnegativeInteger(windowMs);
  requireNonnegativeInteger(otherRequests);
  const limit = execution === undefined ? undefined : executionLimits[execution];
  const sharedWindowMs = Math.min(windowMs, limit?.timeoutMs ?? windowMs);
  const sharedRequests = Math.max(0, Math.ceil(sharedWindowMs / 1_000) - otherRequests);
  const maxRequests = Math.min(sharedRequests, limit?.maxRequests ?? sharedRequests);
  if (requiredRequests === undefined) {
    return { status: 'held', reason: 'request_count_unconfirmed', maxRequests } as const;
  }
  requireNonnegativeInteger(requiredRequests);
  if (requiredRequests > maxRequests) {
    return {
      status: 'held',
      reason: 'request_limit',
      maxRequests,
      shortfall: requiredRequests - maxRequests,
    } as const;
  }
  return { status: 'within_request_limit', maxRequests } as const;
}
