import { closeSync, constants, fstatSync, fsyncSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privateStateDirectory } from './candidate-telegram.ts';
import { record } from './toss-values.ts';

export function openReportState(directory: string, tradeDate: string) {
  if (!privateStateDirectory(directory)) throw new Error('REPORT_STATE_UNAVAILABLE');
  const path = join(directory, `investment-report-${tradeDate}.sqlite`);
  const fd = openSync(
    path,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.nlink !== 1
    )
      throw new Error('REPORT_STATE_UNAVAILABLE');
  } finally {
    closeSync(fd);
  }
  const db = new DatabaseSync(path, { timeout: 50 });
  try {
    // Exclusive mode keeps this process's lock across durable commits and releases it on death.
    db.exec(`PRAGMA synchronous=EXTRA;
      BEGIN EXCLUSIVE;
      PRAGMA locking_mode=EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS attempts (effect TEXT PRIMARY KEY, outcome TEXT NOT NULL);
      COMMIT;`);
    const parent = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
    return {
      previous(effect: 'model' | 'delivery') {
        const row = db.prepare('SELECT outcome FROM attempts WHERE effect = ?').get(effect);
        if (!row) return;
        const outcomes =
          effect === 'model'
            ? ['unknown', 'completed', 'MODEL_CALL_FAILED', 'MODEL_RESPONSE_INVALID']
            : ['unknown', 'accepted', 'rejected'];
        if (typeof row.outcome !== 'string' || !outcomes.includes(row.outcome))
          throw new Error('REPORT_STATE_UNAVAILABLE');
        return row.outcome;
      },
      begin(effect: 'model' | 'delivery') {
        db.prepare("INSERT INTO attempts VALUES (?, 'unknown')").run(effect);
      },
      finish(effect: 'model' | 'delivery', outcome: string) {
        db.prepare('UPDATE attempts SET outcome = ? WHERE effect = ?').run(outcome, effect);
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    if (record(error) && error.errcode === 5) return;
    throw error;
  }
}

export type ReportState = NonNullable<ReturnType<typeof openReportState>>;
