import assert from 'node:assert/strict';
import { readSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { constants, DatabaseSync } from 'node:sqlite';

export async function waitForContenders(attempts) {
  const closed = attempts.map(
    ({ child }) => new Promise((resolve) => child.once('close', resolve)),
  );
  try {
    return await Promise.all(attempts.map(({ done }) => done));
  } finally {
    for (const { child } of attempts) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.all(closed);
  }
}

export function pairContenders(t) {
  const gates = { begin: [], close: [] };
  t.after(() => {
    assert.equal(gates.begin.length, 2);
    assert.equal(gates.close.length, 2);
  });
  return (child) => {
    const pipe = child.stdio[3];
    createInterface({ input: pipe }).on('line', (stage) => {
      const gate = gates[stage];
      gate.push(pipe);
      if (gate.length === 2) {
        for (const peer of gate) peer.write('x');
      }
    });
  };
}

function rendezvous(stage) {
  writeSync(3, `${stage}\n`);
  assert.equal(readSync(3, Buffer.alloc(1)), 1);
}

export function synchronizeFirstOpen() {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    DatabaseSync.prototype.exec = exec;
    let started = false;
    this.setAuthorizer((action, operation) => {
      if (!started && action === constants.SQLITE_TRANSACTION && operation === 'BEGIN') {
        started = true;
        rendezvous('begin');
      }
      return constants.SQLITE_OK;
    });
    const close = this.close;
    this.close = function () {
      rendezvous('close');
      close.call(this);
    };
    return exec.call(this, sql);
  };
}
