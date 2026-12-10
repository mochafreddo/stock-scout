import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/oci-release-switch.sh', import.meta.url));
const units = ['stock-scout-candidate-alert', 'stock-scout-investment-report'];
const ref = 'refs/heads/release-test';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stock-scout-oci-release-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const git = (...args) =>
    execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    }).trim();
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  git('init', '-q', '-b', 'release-test');
  writeFileSync(join(repo, 'README.md'), 'Base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const old = join(root, 'opt/stock-scout/releases', base);
  mkdirSync(join(root, 'var/backups'), { recursive: true });
  mkdirSync(join(root, 'run/lock'), { recursive: true });
  mkdirSync(join(old, '..'), { recursive: true });
  git('clone', '-q', '--depth=1', `file://${repo}`, old);
  writeFileSync(
    join(repo, 'scripts/oci-synthetic-preflight.sh'),
    '#!/bin/sh\nprintf "preflight\\n" >> "$TRACE"\necho preflight\n',
    {
      mode: 0o755,
    },
  );
  git('add', '.');
  git('commit', '-qm', 'intermediate');
  const intermediate = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'README.md'), 'Target\n');
  git('add', '.');
  git('commit', '-qm', 'target');
  const target = git('rev-parse', 'HEAD');
  const bundle = join(root, 'release.bundle');
  git('bundle', 'create', bundle, ref, `^${base}`);
  const checksum = createHash('sha256').update(readFileSync(bundle)).digest('hex');
  const configs = units.map((unit) =>
    join(root, 'etc/systemd/system', `${unit}.service.d`, '90-stock-scout-release.conf'),
  );
  const previous = configs.map((path, index) => {
    mkdirSync(join(path, '..'), { recursive: true });
    const content =
      '[Service]\nWorkingDirectory=' +
      old +
      '\nExecStart=\nExecStart=/opt/runtime/bin/node ' +
      old +
      '/scripts/' +
      units[index].replace('stock-scout-', '') +
      '.ts --send\n';
    writeFileSync(path, content);
    return content;
  });
  const trace = join(root, 'trace');
  writeFileSync(trace, '');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const stub = join(root, 'stub.mjs');
  writeFileSync(
    stub,
    `
      import { appendFileSync, copyFileSync, readFileSync, renameSync } from 'node:fs';
      import { createHash } from 'node:crypto';
      const [command, ...args] = process.argv.slice(2);
      const { configs, trace } = JSON.parse(process.env.DEPLOY_FIXTURE);
      const log = (event) => appendFileSync(trace, event + '\\n');
      if (command === 'systemctl') {
        if (args[0] === 'daemon-reload') log('reload');
        else {
          const file = configs[args[1].startsWith('stock-scout-candidate-alert') ? 0 : 1];
          const config = readFileSync(file, 'utf8');
          const value = (key) => config.split('\\n').findLast((s) => s.startsWith(key)).slice(key.length);
          if (args[1].endsWith('.timer') && args.includes('--property=ActiveState')) console.log('active');
          else if (args[1].endsWith('.timer') && args.includes('--value')) console.log(process.env.NO_TIMER_DATE ? 'n/a' : 'fixture-future');
          else if (args[1].endsWith('.timer')) console.log('ActiveState=active\\nUnitFileState=enabled');
          else if (args.includes('--property=ActiveState')) console.log('inactive');
          else if (args.includes('--property=WorkingDirectory')) console.log(value('WorkingDirectory='));
          else if (args.includes('--property=NeedDaemonReload')) console.log('no');
          else if (args.includes('--property=DropInPaths')) console.log(file);
          else if (args.includes('--property=ExecStart')) {
            const command = process.env.WRONG_EXEC === '1' ? '/opt/runtime/bin/node /stale/report.ts --send' : value('ExecStart=');
            console.log('{ path=/opt/runtime/bin/node ; argv[]=' + command + ' ; ignore_errors=no ; }');
          }
          else throw Error(args.join(' '));
        }
      } else if (command === 'date') {
        console.log(args[0] === '-d' ? '100000' : '1000');
      } else if (command === 'systemd-analyze' && process.env.FAIL_RECOVERY === '1') {
        process.exit(8);
      } else if (command === 'mv') {
        const [from, to] = args.slice(-2);
        if (from.includes('.next.')) {
          if (to === configs[1] && process.env.FAIL_SECOND === '1') process.exit(7);
          log('switch ' + configs.indexOf(to));
        }
        if (from.includes('.rollback.')) {
          if (to === configs[1] && process.env.FAIL_RECOVERY === '1') process.exit(9);
          log('restore ' + configs.indexOf(to));
        }
        renameSync(from, to);
      } else if (command === 'install') {
        copyFileSync(...args.slice(-2));
      } else if (command === 'stat') console.log({ '%u': '0', '%u:%a': '0:750', '%u:%g:%a': '0:0:644' }[args[1]]);
      else if (command === 'sha256sum') {
        const [digest, file] = readFileSync(0, 'utf8').trimEnd().split('  ');
        process.exitCode = createHash('sha256').update(readFileSync(file)).digest('hex') === digest ? 0 : 1;
      }
    `,
  );
  for (const name of [
    'systemctl',
    'systemd-analyze',
    'date',
    'mv',
    'install',
    'stat',
    'sha256sum',
    'flock',
    'chown',
    'find',
  ]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "$TEST_NODE" "$TEST_STUB" "\${0##*/}" "$@"\n`, {
      mode: 0o700,
    });
  }
  return {
    base,
    target,
    intermediate,
    previous,
    configs,
    run(args = {}, failSecond = false) {
      return spawnSync(
        '/bin/bash',
        [
          '-c',
          'source "$1"; shift; deploy_release "$@"',
          'synthetic-deploy',
          script,
          root,
          args.base ?? base,
          args.target ?? target,
          args.ref ?? ref,
          bundle,
          args.checksum ?? checksum,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            TEST_NODE: process.execPath,
            TEST_STUB: stub,
            TRACE: trace,
            DEPLOY_FIXTURE: JSON.stringify({ configs, trace }),
            FAIL_SECOND: failSecond ? '1' : '0',
            WRONG_EXEC: args.wrongExec ? '1' : '0',
            FAIL_RECOVERY: args.failRecovery ? '1' : '0',
            NO_TIMER_DATE: args.noTimerDate ? '1' : '',
          },
        },
      );
    },
    trace: () => readFileSync(trace, 'utf8').trim(),
  };
}

test('an OCI release changes both drop-ins after its synthetic preflight', (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /preflight[\s\S]*DEPLOYED sha=/);
  assert.equal(f.trace(), 'preflight\nswitch 0\nswitch 1\nreload');
  assert.deepEqual(
    f.configs.map((path) => readFileSync(path, 'utf8')),
    f.previous.map((text) => text.replaceAll(f.base, f.target)),
  );
});

for (const [input, error] of [
  ['base', /Installed release SHA does not match the base/],
  ['target', /Bundle ref does not match the target SHA/],
]) {
  test(`an unexpected ${input} SHA leaves both drop-ins intact`, (t) => {
    const f = fixture(t);
    const unexpected = input === 'base' ? 'f'.repeat(40) : f.intermediate;
    const result = f.run({ [input]: unexpected });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
    assert.equal(f.trace(), '');
    assert.deepEqual(
      f.configs.map((path) => readFileSync(path, 'utf8')),
      f.previous,
    );
  });
}

test('a stale effective ExecStart leaves both drop-ins intact', (t) => {
  const f = fixture(t);
  const result = f.run({ wrongExec: true });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Effective ExecStart does not match/);
  assert.equal(f.trace(), '');
  assert.deepEqual(
    f.configs.map((path) => readFileSync(path, 'utf8')),
    f.previous,
  );
});

test('an active timer without a next trigger blocks the switch', (t) => {
  const f = fixture(t);
  const result = f.run({ noTimerDate: true });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Active timer without a next trigger/);
  assert.equal(f.trace(), '');
});

test('failure during the second replacement restores the original pair and permits retry', (t) => {
  const f = fixture(t);
  const failed = f.run({}, true);
  assert.equal(failed.status, 7, failed.stderr);
  assert.match(failed.stdout, new RegExp(`ROLLBACK_VERIFIED sha=${f.base}`));
  assert.equal(f.trace(), 'preflight\nswitch 0\nrestore 0\nreload');
  assert.deepEqual(
    f.configs.map((path) => readFileSync(path, 'utf8')),
    f.previous,
  );

  const retried = f.run();
  assert.equal(retried.status, 0, retried.stderr);
  assert.match(retried.stdout, new RegExp(`DEPLOYED sha=${f.target}`));
});

test('an incomplete recovery preserves both backups and skips reloading systemd', (t) => {
  const f = fixture(t);
  const result = f.run({ failRecovery: true });
  assert.equal(result.status, 8, result.stderr);
  assert.equal(f.trace(), 'preflight\nswitch 0\nswitch 1\nrestore 0');
  const backup = result.stderr.match(/ROLLBACK_UNVERIFIED backup=(.+)/)?.[1];
  assert.ok(backup, result.stderr);
  assert.deepEqual(
    units.map((unit) => readFileSync(join(backup, `${unit}.conf`), 'utf8')),
    f.previous,
  );
});
