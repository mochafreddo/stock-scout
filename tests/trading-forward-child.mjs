import { readFileSync, readSync, writeSync } from 'node:fs';
import { constants, DatabaseSync } from 'node:sqlite';
import { runTradingForwardDay } from '../scripts/trading-forward.ts';

globalThis.fetch = () => process.exit(2);

function rendezvous(stage) {
  writeSync(1, `${stage}\n`);
  readSync(3, Buffer.alloc(1));
}

const exec = DatabaseSync.prototype.exec;
let started = false;
DatabaseSync.prototype.exec = function (sql) {
  this.setAuthorizer((action, operation) => {
    if (!started && action === constants.SQLITE_TRANSACTION && operation === 'BEGIN') {
      started = true;
      rendezvous('begin');
    }
    return constants.SQLITE_OK;
  });
  return exec.call(this, sql);
};

const close = DatabaseSync.prototype.close;
DatabaseSync.prototype.close = function () {
  rendezvous('close');
  close.call(this);
};

try {
  runTradingForwardDay(...JSON.parse(readFileSync(0, 'utf8')));
} catch (error) {
  if (error.errcode === 5 || error.message === 'Unexpected forward date') process.exit(1);
  throw error;
}
