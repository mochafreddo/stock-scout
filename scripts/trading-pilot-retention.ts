import type { DatabaseSync } from 'node:sqlite';
import {
  assessTradingDataUse,
  type DataUseEvidence,
  type PilotItem,
  pilotItems,
  requiredPilotItems,
  type StorageReview,
  storageDeadline,
} from './trading-data-access.ts';
import { pilotRecord } from './trading-pilot-records.ts';
import { openTrialDatabase } from './trading-trial-database.ts';

export type PilotSource = { directory: string; accountId: string; environment: string };
type PilotPlan = {
  evidence: DataUseEvidence;
  reviews: Partial<Record<PilotItem, StorageReview>>;
  runUntil: number;
};

export function startPilotRetention(source: PilotSource, plan: PilotPlan) {
  const { evidence, reviews, runUntil } = structuredClone(plan);
  const now = Date.now();
  if (!source.accountId.trim() || !Number.isSafeInteger(runUntil) || runUntil <= now) return 'held';
  const allowed = pilotItems.flatMap((item) => {
    const review = reviews[item];
    if (
      !review ||
      review.environment !== source.environment ||
      assessTradingDataUse(evidence, { storage: { item, now, review } }).status !== 'eligible'
    )
      return [];
    return [{ item, review, until: storageDeadline(review, now, evidence.maxRetentionDays) }];
  });
  if (
    !requiredPilotItems.every((key) =>
      allowed.some((r) => r.item === key && r.review.neededUntil >= runUntil),
    )
  )
    return 'held';
  const db = openTrialDatabase(source.directory, 'pilot.sqlite', true);
  try {
    db.exec(`CREATE TABLE trial(account TEXT, environment TEXT, run_until INTEGER);
 CREATE TABLE records(item TEXT NOT NULL, body TEXT NOT NULL);
 CREATE TABLE policy(item TEXT PRIMARY KEY, deadline INTEGER NOT NULL,
   authority TEXT, source TEXT, reason TEXT, purpose TEXT, complete_when TEXT, needed_until INTEGER,
   internal_until INTEGER, provider_until INTEGER, provider_days INTEGER);`);
    db.prepare('INSERT INTO trial VALUES(?,?,?)').run(
      source.accountId,
      source.environment,
      runUntil,
    );
    const insert = db.prepare('INSERT INTO policy VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    for (const { item, review, until } of allowed)
      insert.run(
        item,
        until,
        review.authority,
        review.source,
        review.reason,
        review.purpose,
        review.completeWhen,
        review.neededUntil,
        review.expiresAt,
        review.providerUntil ?? null,
        evidence.maxRetentionDays ?? null,
      );
    db.exec('COMMIT');
    return 'ready';
  } finally {
    db.close();
  }
}

type Cleanup = 'clean' | 'pending';
type PilotAccess = {
  db: DatabaseSync;
  runUntil: number;
  active: Map<string, number>;
  cleanup: Cleanup;
};

function cleanupExpired(db: DatabaseSync): Cleanup {
  const expired = db.prepare(
    'SELECT item FROM policy WHERE deadline=0 UNION SELECT item FROM records WHERE item NOT IN (SELECT item FROM policy)',
  );
  const remove = db.prepare('DELETE FROM records WHERE item=?');
  const forget = db.prepare('DELETE FROM policy WHERE item=?');
  for (const row of expired.all()) {
    try {
      forget.run(row.item);
      remove.run(row.item);
    } catch (error) {
      if (!db.isTransaction) throw error;
    }
  }
  return expired.get() ? 'pending' : 'clean';
}

function access<T>(
  source: PilotSource,
  action: (context: PilotAccess) => T,
  completed?: PilotItem,
) {
  const db = openTrialDatabase(source.directory, 'pilot.sqlite', false);
  try {
    const trial = db.prepare('SELECT * FROM trial').get();
    if (!trial || trial.account !== source.accountId || trial.environment !== source.environment)
      throw new Error('Pilot scope mismatch');
    db.prepare('UPDATE policy SET deadline=0 WHERE deadline>0 AND (deadline<=? OR item=?)').run(
      Date.now(),
      completed ?? null,
    );
    if (completed && db.prepare('SELECT 1 FROM policy WHERE item=? AND deadline>0').get(completed))
      throw new Error('Pilot revocation failed');
    db.exec('COMMIT; BEGIN EXCLUSIVE');
    const cleanup = cleanupExpired(db);
    db.exec('COMMIT; BEGIN EXCLUSIVE');
    const active = new Map(
      db
        .prepare('SELECT item,deadline FROM policy WHERE deadline>?')
        .all(Date.now())
        .map((row) => [String(row.item), Number(row.deadline)]),
    );
    const runUntil = requiredPilotItems.every(
      (key) => (active.get(key) ?? 0) >= Number(trial.run_until),
    )
      ? Number(trial.run_until)
      : 0;
    const result = action({ db, runUntil, active, cleanup });
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

export function resumePilotRetention(source: PilotSource) {
  return access(source, ({ runUntil }) => (Date.now() < runUntil ? 'ready' : 'held'));
}

export function appendPilotRecords(source: PilotSource, rows: readonly unknown[]) {
  const records = rows.map(pilotRecord);
  return access(source, ({ db, runUntil, active }) => {
    if (Date.now() >= runUntil) throw new Error('Pilot held');
    const insert = db.prepare('INSERT INTO records VALUES(?,?)');
    const inserted = new Map<PilotItem, number>();
    for (const { item, body } of records) {
      if ((active.get(item) ?? 0) <= Date.now()) continue;
      insert.run(item, body);
      inserted.set(item, (inserted.get(item) ?? 0) + 1);
    }
    const finish = Date.now();
    if (finish >= runUntil) throw new Error('Pilot held');
    let count = 0;
    for (const [item, n] of inserted) {
      const deadline = active.get(item) ?? 0;
      if (finish >= deadline) {
        db.prepare('DELETE FROM records WHERE item=?').run(item);
      } else count += n;
    }
    return count;
  });
}

function readRows(source: PilotSource) {
  return access(source, ({ db }) =>
    db
      .prepare(
        'SELECT item,body,deadline FROM records JOIN policy USING(item) WHERE deadline>? ORDER BY records.rowid',
      )
      .all(Date.now())
      .map((row) => {
        const value = JSON.parse(String(row.body));
        if (pilotRecord(value).item !== row.item) throw new Error('Pilot record mismatch');
        return { value, deadline: Number(row.deadline) };
      }),
  );
}

export function readPilotRecords(source: PilotSource) {
  const rows = readRows(source);
  const now = Date.now();
  return rows.filter((row) => row.deadline > now).map((row) => row.value);
}

export function pilotReportJson(source: PilotSource) {
  const rows = readRows(source).filter((row) =>
    ['valuation', 'risk', 'recovery', 'statistics', 'operations'].includes(row.value.item),
  );
  const body = JSON.stringify(rows.map((row) => row.value));
  const now = Date.now();
  return rows.some((row) => row.deadline <= now) ? '[]' : body;
}

export function runRetainedPilot(
  source: PilotSource,
  calculate: (history: readonly unknown[]) => readonly unknown[],
  plan?: PilotPlan,
) {
  const scope = { ...source };
  if (plan && startPilotRetention(scope, plan) === 'held') return 'held';
  const history = readPilotRecords(scope).filter((row) =>
    requiredPilotItems.some((item) => row.item === item),
  );
  if (resumePilotRetention(scope) === 'held') return 'held';
  appendPilotRecords(scope, calculate(history));
  return 'ready';
}

export function completePilotPurpose(source: PilotSource, item: PilotItem) {
  return access(source, ({ cleanup }) => cleanup, item);
}

export function sweepPilotRetention(source: PilotSource) {
  return access(source, ({ cleanup }) => cleanup);
}

export function watchPilotRetention(source: PilotSource) {
  const scope = { ...source };
  let timer: NodeJS.Timeout;
  function sweep() {
    const retryMs = 60_000;
    let delay = retryMs;
    try {
      const next = access(scope, ({ db, cleanup }) => {
        const deadline = db
          .prepare('SELECT min(deadline) AS next FROM policy WHERE deadline>0')
          .get()?.next;
        return deadline === null && cleanup === 'clean' ? null : Number(deadline ?? Infinity);
      });
      if (next === null) return;
      delay = Math.min(delay, Math.max(1, next - Date.now()));
    } catch {
      delay = retryMs;
    }
    timer = setTimeout(sweep, delay);
  }
  sweep();
  return () => clearTimeout(timer);
}
