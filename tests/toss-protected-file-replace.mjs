import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import { snapshot } from './toss-cli-helper.mjs';

const {
  TOSS_STATE_DIR: directory,
  TEST_CLI_TRACE: trace,
  TEST_REPLACE_FILENAME: filename,
  TEST_REPLACE_COUNT: count,
  TEST_REPLACE_SNAPSHOT: snapshotPath,
} = process.env;
const target = join(directory, filename);
const open = fs.openSync;
let attempts = 0;
let takingSnapshot = false;
fs.openSync = (path, ...args) => {
  const fd = open(path, ...args);
  if (path === target && !takingSnapshot && attempts < Number(count)) {
    const replacement = `${trace}.replace-${attempts++}`;
    if (fs.existsSync(replacement)) fs.renameSync(replacement, path);
    else fs.unlinkSync(path);
    if (snapshotPath) {
      takingSnapshot = true;
      fs.writeFileSync(snapshotPath, serialize(snapshot(directory)));
      takingSnapshot = false;
    }
  }
  return fd;
};
syncBuiltinESMExports();
