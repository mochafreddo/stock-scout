import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const command = new URL('../scripts/oci-synthetic-preflight.sh', import.meta.url);
const runtime = '/opt/test/runtime';
const cache = `${runtime}/compat/ld.so.cache:/etc/ld.so.cache`;

function run(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'stock-scout-oci-preflight-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const trace = join(directory, 'trace');
  writeFileSync(trace, '');
  for (const [name, contents] of Object.entries({
    systemctl: `case "$*" in
      *--property=User*) echo stock-scout-alert ;;
      *--property=ExecStart*) printf '{ path=%s ; argv[]=%s --send ; }\n' "$TEST_NODE_PATH" "$TEST_NODE_PATH" ;;
      *--property=BindReadOnlyPaths*) echo "$TEST_MOUNT" ;;
      *) exit 99 ;;
    esac`,
    id: 'echo 501',
    'systemd-run': `printf '%s\n' "$*" >> "$TEST_TRACE"
    if [ "$TEST_FAIL_CHILD" = true ]; then exit 7; fi
    while [ "$#" -gt 0 ]; do
      if [ "$1" = '--test' ]; then
        if [ "$TEST_UNMATCHED" = true ]; then
          echo 'ok 1 - tests/candidate-telegram.test.mjs'
          echo '# pass 1'
          exit 0
        fi
        exec "$TEST_NODE" "$@"
      fi
      shift
    done`,
  })) {
    writeFileSync(join(directory, name), `#!/bin/sh\n${contents}\n`, { mode: 0o700 });
  }
  const result = spawnSync('/bin/bash', [fileURLToPath(command)], {
    encoding: 'utf8',
    env: {
      PATH: `${directory}:${process.env.PATH}`,
      TEST_TRACE: trace,
      TEST_MOUNT: `${cache}:rbind`,
      TEST_NODE_PATH: `${runtime}/bin/node`,
      TEST_NODE: process.execPath,
      ...options,
    },
  });
  return { ...result, calls: readFileSync(trace, 'utf8').split('\n').filter(Boolean) };
}

test('OCI preflight runs both reports in isolation after their child Node checks', (t) => {
  const { status, stderr, calls } = run(t);
  assert.equal(status, 0, stderr);
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.ok(call.includes('--property=PrivateNetwork=yes'));
    assert.ok(call.includes('--property=ProtectSystem=strict'));
    assert.ok(
      call.includes(
        '--property=InaccessiblePaths=-/etc/stock-scout-alert -/var/lib/stock-scout-alert',
      ),
    );
    assert.ok(call.includes(`--property=BindReadOnlyPaths=${cache}`));
    assert.ok(call.includes('--property=User=stock-scout-alert'));
    assert.ok(call.includes('/usr/bin/env -i '));
  }
  assert.ok(calls[0].includes('env: {}'));
  assert.ok(calls[1].includes('tests/candidate-telegram.test.mjs'));
  assert.ok(calls[2].includes('env: {}'));
  assert.ok(calls[3].includes('tests/investment-report.test.mjs'));
});

test('OCI preflight rejects another mount and stops before tests on a child failure', (t) => {
  const unsupported = run(t, { TEST_MOUNT: '/private/state:/etc/ld.so.cache:rbind' });
  assert.equal(unsupported.status, 1, unsupported.stderr);
  assert.match(unsupported.stderr, /unsupported loader mount/);
  assert.deepEqual(unsupported.calls, []);
  const failed = run(t, { TEST_FAIL_CHILD: 'true' });
  assert.equal(failed.status, 7, failed.stderr);
  assert.equal(failed.calls.length, 1);
  assert.ok(failed.calls[0].includes('env: {}'));
});

test('OCI preflight fails when the selected test did not run', (t) => {
  const { status, stderr, calls } = run(t, { TEST_UNMATCHED: 'true' });
  assert.equal(status, 1, stderr);
  assert.match(stderr, /expected the named synthetic test to pass/);
  assert.equal(calls.length, 2);
});

test('OCI preflight accepts system Node when no loader mount is configured', (t) => {
  const { status, stderr, calls } = run(t, { TEST_NODE_PATH: '/bin/node', TEST_MOUNT: '' });
  assert.equal(status, 0, stderr);
  assert.equal(calls.length, 4);
  assert.ok(calls.every((call) => call.includes(' /bin/node ')));
  assert.ok(calls.every((call) => !call.includes('BindReadOnlyPaths')));
});
