const observedTokens = ['missing', 'expired', 'refresh_required', 'valid'];
const observedReasons = ['AUTH_ISSUANCE_UNKNOWN', 'WAIT_REQUIRED', 'LOCK_PRESENT'];

export function classifyReadiness(token: unknown, reasons: string[]) {
  if (token === 'unknown') {
    if (reasons.length !== 1 || observedReasons.includes(reasons[0])) return;
    return reasons[0] === 'AUTH_STATE_TRANSITION_REQUIRED' ? 'blocked' : 'unavailable';
  }
  if (
    observedTokens.some((value) => value === token) &&
    reasons.every((reason) => observedReasons.includes(reason))
  )
    return reasons.length ? 'blocked' : 'ready';
}

export function validReadinessWait(
  reasons: string[],
  milliseconds: unknown,
): milliseconds is number {
  return (
    reasons.length === 1 &&
    reasons[0] === 'WAIT_REQUIRED' &&
    typeof milliseconds === 'number' &&
    Number.isSafeInteger(milliseconds) &&
    milliseconds > 0
  );
}
