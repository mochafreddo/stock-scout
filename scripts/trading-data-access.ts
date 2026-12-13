type Evidence = 'confirmed' | 'denied' | 'unconfirmed';
const requiredEvidence = ['access', 'processing', 'coverage'] as const;

type DataUseEvidence = {
  access?: Evidence;
  processing?: Evidence;
  coverage?: Evidence;
  maxRetentionDays?: number;
  transfer?: Evidence;
};

type DataUseBlocker =
  | {
      requirement: (typeof requiredEvidence)[number] | 'transfer';
      reason: Exclude<Evidence, 'confirmed'>;
    }
  | { requirement: 'retention'; reason: 'unconfirmed' | 'duration_exceeded' };

export function assessTradingDataUse(
  evidence: DataUseEvidence,
  { retentionDays = 0, transfer = false }: { retentionDays?: number; transfer?: boolean } = {},
) {
  requireNonnegativeInteger(retentionDays);
  const blockers: DataUseBlocker[] = [];
  for (const requirement of requiredEvidence) {
    const reason = evidence[requirement] ?? 'unconfirmed';
    if (reason !== 'confirmed') blockers.push({ requirement, reason });
  }
  if (retentionDays > 0) {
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
  const transferReason = evidence.transfer ?? 'unconfirmed';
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
