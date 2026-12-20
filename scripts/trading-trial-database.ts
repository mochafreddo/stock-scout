import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privateStateDirectory } from './candidate-telegram.ts';

export function openTrialDatabase(
  directory: string,
  file: 'synthetic-forward.sqlite' | 'pilot.sqlite',
  create: boolean,
) {
  if (!privateStateDirectory(directory)) throw new Error('Unsafe forward directory');
  const path = join(directory, file);
  const fd = openSync(
    path,
    constants.O_RDWR |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK |
      (create ? constants.O_CREAT | constants.O_EXCL : 0),
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600
    )
      throw new Error('Unsafe forward file');
  } finally {
    closeSync(fd);
  }
  const db = new DatabaseSync(path, { timeout: 2500 });
  try {
    // Exclusive mode would retain the shared lock taken by synchronous before BEGIN.
    db.exec(
      'PRAGMA secure_delete=ON; PRAGMA synchronous=EXTRA; BEGIN EXCLUSIVE; PRAGMA locking_mode=EXCLUSIVE;',
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
