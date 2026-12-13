import { isDeepStrictEqual } from 'node:util';
import { laterThan, nonblankText, validTime } from './toss-values.ts';

type RecordTime = { release: string; at: string };
type Evidence = RecordTime & { reference: string };
type RetirementEvidence = {
  actual?: Evidence & { mode: 'actual' };
  drill?: Evidence & { mode: 'synthetic' };
  obsolete?: Evidence & { paths: readonly string[] };
  permission?: RecordTime & { action: 'approve_retirement'; paths: readonly string[] };
};

export function assessTradingRetirement(
  release: string,
  paths: readonly string[],
  at: string,
  { actual, drill, obsolete, permission }: RetirementEvidence,
) {
  function verified(record: RecordTime | undefined) {
    return (
      /^[a-f0-9]{40}$/.test(release) &&
      record?.release === release &&
      validTime(record.at) &&
      validTime(at) &&
      !laterThan(record.at, at)
    );
  }
  const selected = [...new Set(paths)].sort();
  function covers(recorded: readonly string[]) {
    return (
      selected.length > 0 &&
      selected.length === paths.length &&
      selected.every(nonblankText) &&
      Array.isArray(recorded) &&
      isDeepStrictEqual([...recorded].sort(), selected)
    );
  }

  const actualAccepted =
    actual?.mode === 'actual' && verified(actual) && nonblankText(actual.reference);
  const rehearsalComplete =
    drill?.mode === 'synthetic' && verified(drill) && nonblankText(drill.reference);
  const obsoleteVerified =
    !!obsolete && verified(obsolete) && nonblankText(obsolete.reference) && covers(obsolete.paths);
  const approved =
    permission?.action === 'approve_retirement' &&
    verified(permission) &&
    covers(permission.paths) &&
    [actual, drill, obsolete].every(
      (item) => !!item && validTime(item.at) && laterThan(permission.at, item.at),
    );
  const blockers: string[] = [];
  if (!actualAccepted) blockers.push('actual_acceptance');
  if (!rehearsalComplete) blockers.push('recovery_drill');
  if (!obsoleteVerified) blockers.push('obsolete_paths');
  if (!approved) blockers.push('retirement_approval');
  return { rehearsalComplete, actualAccepted, eligible: blockers.length === 0, blockers };
}
