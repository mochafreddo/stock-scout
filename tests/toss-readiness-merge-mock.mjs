import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import { snapshot } from './toss-cli-helper.mjs';

const { TOSS_STATE_DIR: directory, TEST_MERGE_PHASE: phase } = process.env;
const list = fs.readdirSync;
function merge(recordPath) {
  if (!phase.endsWith('missing-state')) {
    const statePath = join(directory, 'state.json');
    const state = JSON.parse(fs.readFileSync(statePath));
    state.clock = JSON.parse(fs.readFileSync(recordPath)).clock;
    const replacement = join(directory, 'merged-state.tmp');
    fs.writeFileSync(replacement, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(replacement, statePath);
  }
  fs.unlinkSync(recordPath);
  fs.writeFileSync(process.env.TEST_MERGE_SNAPSHOT, serialize(snapshot(directory)));
}

if (phase.startsWith('after-open')) {
  const open = fs.openSync;
  const recordPath = join(directory, 'cooldown-22222222-2222-4222-8222-222222222222.json');
  fs.readdirSync = (path, ...args) => {
    const names = list(path, ...args);
    return path === directory ? names.sort() : names;
  };
  fs.openSync = (path, ...args) => {
    const fd = open(path, ...args);
    if (path === recordPath) {
      fs.openSync = open;
      syncBuiltinESMExports();
      merge(path);
    }
    return fd;
  };
} else {
  fs.readdirSync = (path, ...args) => {
    if (path !== directory) return list(path, ...args);
    fs.readdirSync = list;
    syncBuiltinESMExports();
    const names = list(path, ...args);
    const recordPath = join(
      path,
      names.find((name) => name.startsWith('cooldown-')),
    );
    merge(recordPath);
    return phase === 'before-list' ? list(path, ...args) : names;
  };
}
syncBuiltinESMExports();
