import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { deserialize } from 'node:v8';
import { authState, fixture, runCli, selectAccount, snapshot } from './toss-cli-helper.mjs';

function writeState(f, changes = {}) {
  writeFileSync(
    join(f.directory, 'account.json'),
    JSON.stringify({
      alias: 'private-synthetic-account',
      accountSeq: '987654321012345678',
      accountNo: '998877665544',
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(f.directory, 'state.json'), JSON.stringify(authState(changes)), {
    mode: 0o600,
  });
}

async function inspect(f, extra = {}, args = ['readiness']) {
  const before = snapshot(f.directory);
  const result = await runCli(f, [], args, { TEST_PLATFORM: 'darwin', ...extra });
  assert.equal(result.requests.length, 0, 'readiness must not transmit HTTP');
  assert.deepEqual(snapshot(f.directory), before, 'readiness must not change protected files');
  const output = result.stdout + result.stderr;
  for (const value of [
    'synthetic-client',
    'synthetic-secret',
    'synthetic-token',
    createHash('sha256')
      .update(JSON.stringify(['synthetic-client', 'synthetic-secret']))
      .digest('hex'),
    'private-synthetic-account',
    '987654321012345678',
    '998877665544',
    'another-boot',
    '11111111-1111-4111-8111-111111111111',
    f.directory,
  ])
    assert.ok(!output.includes(value), 'readiness must not expose protected values');
  for (const name of ['credentials.json', 'state.json', 'account.json']) {
    const content = before.entries[name]?.content?.toString();
    if (content)
      assert.ok(!output.includes(content), 'readiness must not expose raw protected files');
  }
  return { ...result, out: JSON.parse(result.stdout) };
}

test('readiness reports locally ready without HTTP or protected-directory changes', async () => {
  const f = fixture();
  try {
    writeState(f);
    const result = await inspect(f);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.out.version, 1);
    assert.equal(result.out.status, 'success');
    assert.deepEqual(result.out.data, [{ readiness: 'ready', token: 'valid', reasons: [] }]);
    assert.equal(result.out.source.endpoint, 'local:readiness');
    assert.equal(typeof result.out.retrievedAt, 'string');
  } finally {
    f.close();
  }
});

test('readiness reports missing and expired cached tokens without issuing them', async () => {
  for (const [changes, token] of [
    [null, 'missing'],
    [{ token: undefined }, 'missing'],
    [
      { token: { value: 'synthetic-token', expiresAt: Date.parse('2026-11-06T15:00:00Z') } },
      'expired',
    ],
    [
      { token: { value: 'synthetic-token', expiresAt: Date.parse('2026-11-06T15:00:10Z') } },
      'refresh_required',
    ],
  ]) {
    const f = fixture();
    try {
      if (changes) writeState(f, changes);
      const result = await inspect(f);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.stderr, '');
      assert.deepEqual(result.out.data, [{ readiness: 'ready', token, reasons: [] }]);
    } finally {
      f.close();
    }
  }
});

test('readiness and prices reject malformed shared token expiration without HTTP', async () => {
  const f = fixture();
  try {
    const state = authState();
    state.token.expiresNs = null;
    writeState(f, state);
    const ready = await inspect(f);
    assert.equal(ready.status, 1, ready.stdout);
    assert.equal(ready.out.error.code, 'AUTH_STORAGE');
    const prices = await runCli(f);
    assert.equal(prices.status, 1, prices.stdout);
    assert.equal(JSON.parse(prices.stdout).error.code, 'AUTH_STORAGE');
    assert.equal(prices.requests.length, 0);
  } finally {
    f.close();
  }
});

test('readiness exposes each lock, pending issuance and active reservation independently', async () => {
  for (const kind of ['client.lock', 'issuance.lock', 'account.lock', 'pending', 'reservation']) {
    const f = fixture();
    try {
      writeState(f, {
        ...(kind === 'pending' ? { pending: true, token: undefined } : {}),
        ...(kind === 'reservation'
          ? {
              clock: {
                id: 'darwin-mach-continuous:11111111-1111-4111-8111-111111111111',
                nextNs: '000000000001793977260000000000',
              },
            }
          : {}),
      });
      if (kind.endsWith('.lock')) mkdirSync(join(f.directory, kind), { mode: 0o700 });
      const result = await inspect(f);
      const code =
        kind === 'pending'
          ? 'AUTH_ISSUANCE_UNKNOWN'
          : kind === 'reservation'
            ? 'WAIT_REQUIRED'
            : 'LOCK_PRESENT';
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.equal(result.out.data[0].readiness, 'blocked');
      assert.deepEqual(result.out.data[0].reasons, [code]);
      assert.equal(result.out.error.code, code);
      assert.equal(result.stderr.trim(), code);
    } finally {
      f.close();
    }
  }
});

test('readiness reports the rounded wait to the latest shared deadline and clears it at the boundary', async () => {
  const f = fixture();
  try {
    const { fingerprint, clock } = authState();
    const now = 1793977200000000000n;
    const deadline = now + 50000001n;
    writeState(f, { clock: { ...clock, nextNs: '000000000001793977200020000000' } });
    const cooldown = join(f.directory, 'cooldown-11111111-1111-4111-8111-111111111111.json');
    const writeCooldown = (nextNs) =>
      writeFileSync(
        cooldown,
        JSON.stringify({
          fingerprint,
          clock: { ...clock, nextNs: String(nextNs).padStart(30, '0') },
        }),
        { mode: 0o600 },
      );
    writeCooldown(deadline);
    const clockFile = `${f.cliTrace}.clock`;
    const at = (nowNs) => {
      writeFileSync(clockFile, JSON.stringify({ nowNs: String(nowNs) }), { mode: 0o600 });
      return inspect(f, {
        TEST_REAL_CLOCK: '1',
        TEST_SHARED_CLOCK_FILE: clockFile,
        TEST_CLOCK_WALL_FIXED: String(Date.parse('2026-11-06T15:00:00Z')),
      });
    };
    for (const [instant, retryAfterMs] of [
      [now, 51],
      [deadline - 1n, 1],
    ]) {
      const result = await at(instant);
      assert.equal(result.status, 1);
      assert.equal(result.out.status, 'error');
      assert.equal(result.out.error.code, 'WAIT_REQUIRED');
      assert.deepEqual(result.out.omissions, []);
      assert.deepEqual(result.out.data, [
        { readiness: 'blocked', token: 'valid', reasons: ['WAIT_REQUIRED'], retryAfterMs },
      ]);
    }
    const ready = await at(deadline);
    assert.equal(ready.status, 0);
    assert.deepEqual(ready.out.data, [{ readiness: 'ready', token: 'valid', reasons: [] }]);

    writeCooldown(now + 9007199254740991000001n);
    const overflow = await at(now);
    assert.equal(overflow.status, 1);
    assert.deepEqual(overflow.out.data, [
      { readiness: 'blocked', token: 'valid', reasons: ['WAIT_REQUIRED'] },
    ]);
  } finally {
    f.close();
  }
});

test('readiness validates cooldown records before reporting locks and retains expired records', async () => {
  for (const kind of ['malformed', 'clock', 'expired']) {
    const f = fixture();
    try {
      writeState(f);
      const state = JSON.parse(readFileSync(join(f.directory, 'state.json')));
      mkdirSync(join(f.directory, 'client.lock'), { mode: 0o700 });
      writeFileSync(
        join(f.directory, 'cooldown-11111111-1111-4111-8111-111111111111.json'),
        JSON.stringify({
          fingerprint: state.fingerprint,
          clock:
            kind === 'malformed'
              ? { id: state.clock.id, nextNs: 'invalid' }
              : { id: kind === 'clock' ? 'another-boot' : state.clock.id, nextNs: '0'.repeat(30) },
        }),
        { mode: 0o600 },
      );
      const result = await inspect(f);
      const code =
        kind === 'malformed'
          ? 'AUTH_STORAGE'
          : kind === 'clock'
            ? 'CLOCK_UNCERTAIN'
            : 'LOCK_PRESENT';
      assert.equal(result.status, 1);
      assert.equal(result.out.error.code, code);
      assert.equal(result.out.data[0].readiness, kind === 'expired' ? 'blocked' : 'unavailable');
      assert.equal(result.out.data[0].clockCause, kind === 'clock' ? 'mismatch' : undefined);
    } finally {
      f.close();
    }
  }
});

test('readiness safely reports missing configuration, unsafe protection and unavailable clock', async () => {
  for (const kind of [
    'missing-directory-config',
    'missing-directory',
    'missing-credentials',
    'invalid-credentials',
    'unsafe-directory',
    'unsafe-credentials',
    'unsafe-state',
    'unsafe-lock',
    'clock-unavailable',
    'unsupported-platform',
  ]) {
    const f = fixture();
    try {
      writeState(f);
      const extra = {};
      let code = 'AUTH_STORAGE';
      if (kind === 'missing-directory-config') extra.TOSS_STATE_DIR = undefined;
      if (kind === 'missing-directory') extra.TOSS_STATE_DIR = join(f.directory, 'absent');
      if (kind === 'missing-credentials') unlinkSync(join(f.directory, 'credentials.json'));
      if (kind === 'invalid-credentials') {
        writeFileSync(
          join(f.directory, 'credentials.json'),
          JSON.stringify({ clientId: 'synthetic-client' }),
        );
        code = 'AUTH_CONFIG';
      }
      if (kind === 'unsafe-directory') chmodSync(f.directory, 0o755);
      if (kind === 'unsafe-credentials') chmodSync(join(f.directory, 'credentials.json'), 0o644);
      if (kind === 'unsafe-state') chmodSync(join(f.directory, 'state.json'), 0o644);
      if (kind === 'unsafe-lock') {
        mkdirSync(join(f.directory, 'client.lock'), { mode: 0o700 });
        chmodSync(join(f.directory, 'client.lock'), 0o755);
      }
      if (kind === 'clock-unavailable') extra.TEST_CLOCK_UNAVAILABLE = '1';
      if (kind === 'unsupported-platform') extra.TEST_PLATFORM = 'win32';
      if (kind === 'clock-unavailable' || kind === 'unsupported-platform') code = 'CLOCK_UNCERTAIN';
      const result = await inspect(f, extra);
      assert.equal(result.status, 1, kind);
      assert.equal(result.out.error.code, code, kind);
      assert.equal(result.stderr.trim(), code);
      assert.deepEqual(result.out.data, [
        {
          readiness: 'unavailable',
          token: 'unknown',
          reasons: [code],
          ...(code === 'CLOCK_UNCERTAIN' ? { clockCause: 'unavailable' } : {}),
        },
      ]);
    } finally {
      f.close();
    }
  }
});

test('help discovers readiness and extra arguments are rejected without effects', async () => {
  const f = fixture();
  try {
    const help = await inspect(f, {}, ['--help']);
    assert.equal(help.status, 0);
    assert.equal(
      help.out.data.commands.find((entry) => entry.name === 'readiness').usage,
      'node scripts/toss.ts readiness',
    );
    const invalid = await inspect(f, {}, ['readiness', 'unexpected']);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.out.error.code, 'INPUT_INVALID');
  } finally {
    f.close();
  }
});

test('readiness characterizes a final deadline failure without preserving the ready observation', async () => {
  const f = fixture();
  try {
    writeState(f);
    const result = await inspect(f, {
      TEST_CLOCK_JUMP: 'monotonic',
      TEST_CLOCK_JUMP_AT: '2',
    });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'TIMEOUT');
    assert.deepEqual(result.out.data, [
      { readiness: 'unavailable', token: 'unknown', reasons: ['TIMEOUT'] },
    ]);
    assert.deepEqual(result.out.error, { code: 'TIMEOUT' });
    assert.equal(Object.hasOwn(result.out, 'omissions'), false);
  } finally {
    f.close();
  }
});

test('readiness characterizes failure classification after the CLI redacts its error code', async () => {
  const secret = 'AUTH_STATE_TRANSITION_REQUIRED';
  const f = fixture(secret);
  try {
    writeState(f, {
      fingerprint: createHash('sha256')
        .update(JSON.stringify(['synthetic-client', secret]))
        .digest('hex'),
      version: undefined,
      clock: undefined,
      nextAt: 0,
    });
    const result = await inspect(f);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'SENSITIVE_OUTPUT');
    assert.deepEqual(result.out.data, [
      { readiness: 'unavailable', token: 'unknown', reasons: ['SENSITIVE_OUTPUT'] },
    ]);
    assert.deepEqual(result.out.error, { code: 'SENSITIVE_OUTPUT' });
    assert.equal(Object.hasOwn(result.out, 'omissions'), false);
    assert.ok(!(result.stdout + result.stderr).includes(secret));
  } finally {
    f.close();
  }
});

test('query after readiness still issues missing tokens and revalidates changed state', async () => {
  const f = fixture();
  try {
    const readiness = await inspect(f);
    assert.equal(readiness.status, 0);
    const query = await runCli(f, [], ['prices', 'AAPL'], { TEST_PLATFORM: 'darwin' });
    assert.equal(query.status, 0, query.stdout + query.stderr);
    assert.deepEqual(
      query.requests.map((request) => request.method),
      ['POST', 'GET'],
    );
    writeState(f, { version: undefined, clock: undefined, nextAt: 0 });
    const before = snapshot(f.directory);
    const blocked = await runCli(f, [], ['prices', 'AAPL'], { TEST_PLATFORM: 'darwin' });
    assert.equal(blocked.status, 1);
    assert.equal(JSON.parse(blocked.stdout).error.code, 'AUTH_STATE_TRANSITION_REQUIRED');
    assert.equal(blocked.requests.length, 2);
    // Queries acquire and release locks, so their directory timestamps may change.
    assert.deepEqual(snapshot(f.directory).entries, before.entries);
  } finally {
    f.close();
  }
});

test('readiness distinguishes legacy, corrupt and incompatible-clock states without changing them', async () => {
  for (const [changes, code, readiness] of [
    [
      { version: undefined, clock: undefined, nextAt: 0 },
      'AUTH_STATE_TRANSITION_REQUIRED',
      'blocked',
    ],
    [{ pending: 'false' }, 'AUTH_STORAGE', 'unavailable'],
    [
      { clock: { id: 'another-boot', nextNs: '000000000000000000000000000000' } },
      'CLOCK_UNCERTAIN',
      'unavailable',
    ],
  ]) {
    const f = fixture();
    try {
      writeState(f, changes);
      mkdirSync(join(f.directory, 'client.lock'), { mode: 0o700 });
      const result = await inspect(f);
      assert.equal(result.status, 1);
      assert.equal(result.out.status, 'error');
      assert.equal(result.out.error.code, code);
      assert.equal(result.stderr.trim(), code);
      assert.deepEqual(result.out.data, [
        {
          readiness,
          token: 'unknown',
          reasons: [code],
          ...(code === 'CLOCK_UNCERTAIN' ? { clockCause: 'mismatch' } : {}),
        },
      ]);
    } finally {
      f.close();
    }
  }
});

test('readiness reports pending issuance, waits and locks together without merging or taking them', async () => {
  const f = fixture();
  try {
    writeState(f, { pending: true });
    const state = JSON.parse(readFileSync(join(f.directory, 'state.json')));
    writeFileSync(
      join(f.directory, 'cooldown-11111111-1111-4111-8111-111111111111.json'),
      JSON.stringify({
        fingerprint: state.fingerprint,
        clock: {
          id: state.clock.id,
          nextNs: (BigInt(Date.parse('2026-11-06T15:01:00Z')) * 1000000n)
            .toString()
            .padStart(30, '0'),
        },
      }),
      { mode: 0o600 },
    );
    mkdirSync(join(f.directory, 'client.lock'), { mode: 0o700 });
    const result = await inspect(f);
    assert.equal(result.status, 1);
    assert.equal(result.out.error.code, 'AUTH_ISSUANCE_UNKNOWN');
    assert.equal(result.stderr.trim(), 'AUTH_ISSUANCE_UNKNOWN');
    assert.deepEqual(result.out.omissions, []);
    assert.deepEqual(result.out.data, [
      {
        readiness: 'blocked',
        token: 'valid',
        reasons: ['AUTH_ISSUANCE_UNKNOWN', 'WAIT_REQUIRED', 'LOCK_PRESENT'],
      },
    ]);
  } finally {
    f.close();
  }
});

for (const failure of ['lstatSync:EIO', 'openSync:ENOENT']) {
  test(`shared state read failure (${failure}) preserves the account and prevents HTTP`, async (t) => {
    const f = fixture();
    try {
      assert.equal((await selectAccount(f, 741, ['holdings'])).status, 0);
      const account = join(f.directory, 'account.json');
      const preserved = readFileSync(account);
      const input = join(f.directory, 'selection-input.json');
      writeFileSync(
        input,
        JSON.stringify({ alias: 'secondary', accountSeq: 852, scopes: ['holdings'] }),
      );
      writeFileSync(join(f.directory, 'state.json'), JSON.stringify(authState()), { mode: 0o600 });
      for (const args of [['account-select', input], ['readiness'], ['prices', 'AAPL']]) {
        await t.test(args[0], async () => {
          const result = await runCli(f, [], args, {
            TEST_PLATFORM: 'darwin',
            TEST_STATE_READ_FAILURE: failure,
          });
          assert.deepEqual(result.requests, []);
          assert.deepEqual(readFileSync(account), preserved);
          assert.equal(result.status, 1);
          assert.equal(JSON.parse(result.stdout).error.code, 'AUTH_STORAGE');
          assert.equal(result.stderr.trim(), 'AUTH_STORAGE');
        });
      }
    } finally {
      f.close();
    }
  });
}

for (const [phase, retryAfterMs] of [
  ['before-list', 60000],
  ['after-list', 60000],
  ['missing-state', null],
  ['after-open', 60000],
  ['after-open-later-record', 60001],
  ['after-open-missing-state', null],
]) {
  test(`readiness checks the shared state when a cooldown disappears (${phase})`, async () => {
    const f = fixture();
    try {
      if (retryAfterMs !== null) writeState(f);
      const { fingerprint, clock } = authState();
      const writeCooldown = (id, nextNs) =>
        writeFileSync(
          join(f.directory, `cooldown-${id}.json`),
          JSON.stringify({ fingerprint, clock: { ...clock, nextNs } }),
          { mode: 0o600 },
        );
      writeCooldown('22222222-2222-4222-8222-222222222222', '000000000001793977260000000000');
      if (phase === 'after-open-later-record')
        writeCooldown('11111111-1111-4111-8111-111111111111', '000000000001793977260000000001');
      const clockFile = `${f.cliTrace}.clock`;
      writeFileSync(clockFile, JSON.stringify({ nowNs: '1793977200000000000' }));
      const result = await runCli(f, [], ['readiness'], {
        TEST_PLATFORM: 'darwin',
        TEST_REAL_CLOCK: '1',
        TEST_SHARED_CLOCK_FILE: clockFile,
        TEST_CLOCK_WALL_FIXED: String(Date.parse('2026-11-06T15:00:00Z')),
        NODE_OPTIONS: `--import=${new URL('./toss-readiness-merge-mock.mjs', import.meta.url).href}`,
        TEST_MERGE_PHASE: phase,
        TEST_MERGE_SNAPSHOT: `${f.cliTrace}.snapshot`,
      });
      const code = retryAfterMs === null ? 'AUTH_STORAGE' : 'WAIT_REQUIRED';
      assert.deepEqual(result.requests, []);
      assert.deepEqual(snapshot(f.directory), deserialize(readFileSync(`${f.cliTrace}.snapshot`)));
      assert.equal(result.status, 1);
      assert.equal(result.stderr.trim(), code);
      assert.equal(JSON.parse(result.stdout).error.code, code);
      assert.deepEqual(JSON.parse(result.stdout).data, [
        {
          readiness: retryAfterMs === null ? 'unavailable' : 'blocked',
          token: retryAfterMs === null ? 'unknown' : 'valid',
          reasons: [code],
          ...(retryAfterMs === null ? {} : { retryAfterMs }),
        },
      ]);
    } finally {
      f.close();
    }
  });
}

test('readiness reopens a replaced shared state once and confirms its protection', async (t) => {
  for (const [scenario, code] of [
    ['valid', 'WAIT_REQUIRED'],
    ['missing', 'AUTH_STORAGE'],
    ['second replacement', 'AUTH_STORAGE'],
    ['permissions', 'AUTH_STORAGE'],
    ['multiple links', 'AUTH_STORAGE'],
    ['invalid data', 'AUTH_STORAGE'],
  ]) {
    await t.test(scenario, async () => {
      const f = fixture();
      try {
        writeState(f);
        const { clock } = authState();
        const value = authState({ clock: { ...clock, nextNs: '000000000001793977200050000001' } });
        const replacement = `${f.cliTrace}.replace-0`;
        if (scenario !== 'missing')
          writeFileSync(replacement, JSON.stringify(scenario === 'invalid data' ? {} : value), {
            mode: 0o600,
          });
        if (scenario === 'permissions') chmodSync(replacement, 0o640);
        if (scenario === 'multiple links') linkSync(replacement, `${f.cliTrace}.hardlink`);
        if (scenario === 'second replacement')
          writeFileSync(`${f.cliTrace}.replace-1`, JSON.stringify(value), { mode: 0o600 });
        const clockFile = `${f.cliTrace}.clock`;
        writeFileSync(clockFile, JSON.stringify({ nowNs: '1793977200000000000' }));
        const snapshotPath = `${f.cliTrace}.snapshot`;
        const result = await runCli(f, [], ['readiness'], {
          NODE_OPTIONS: `--import=${new URL('./toss-protected-file-replace.mjs', import.meta.url).href}`,
          TEST_REPLACE_FILENAME: 'state.json',
          TEST_REPLACE_COUNT: scenario === 'second replacement' ? '2' : '1',
          TEST_REPLACE_SNAPSHOT: snapshotPath,
          TEST_PLATFORM: 'darwin',
          TEST_REAL_CLOCK: '1',
          TEST_SHARED_CLOCK_FILE: clockFile,
          TEST_CLOCK_WALL_FIXED: String(Date.parse('2026-11-06T15:00:00Z')),
        });
        assert.deepEqual(result.requests, []);
        assert.deepEqual(snapshot(f.directory), deserialize(readFileSync(snapshotPath)));
        assert.equal(result.status, 1);
        assert.equal(result.stderr.trim(), code);
        const response = JSON.parse(result.stdout);
        assert.equal(response.error.code, code);
        assert.deepEqual(response.data, [
          scenario === 'valid'
            ? { readiness: 'blocked', token: 'valid', reasons: [code], retryAfterMs: 51 }
            : { readiness: 'unavailable', token: 'unknown', reasons: [code] },
        ]);
      } finally {
        f.close();
      }
    });
  }
});

test('query and account selection preserve the shared-state write path retry policy', async (t) => {
  for (const command of ['prices', 'account-select']) {
    await t.test(command, async () => {
      const f = fixture();
      try {
        writeState(f);
        const input = `${f.cliTrace}.selection`;
        writeFileSync(
          input,
          JSON.stringify({ alias: 'primary', accountSeq: '741', scopes: ['holdings'] }),
          { mode: 0o600 },
        );
        writeFileSync(`${f.cliTrace}.replace-0`, JSON.stringify(authState()), { mode: 0o600 });
        const args = command === 'prices' ? ['prices', 'AAPL'] : ['account-select', input];
        const account = join(f.directory, 'account.json');
        const previous = readFileSync(account);
        const result = await runCli(f, [], args, {
          NODE_OPTIONS: `--import=${new URL('./toss-protected-file-replace.mjs', import.meta.url).href}`,
          TEST_REPLACE_FILENAME: 'state.json',
          TEST_REPLACE_COUNT: '1',
          TEST_PLATFORM: 'darwin',
        });
        assert.equal(result.status, 1);
        assert.equal(result.stderr.trim(), 'AUTH_STORAGE');
        assert.equal(JSON.parse(result.stdout).error.code, 'AUTH_STORAGE');
        assert.deepEqual(result.requests, []);
        assert.deepEqual(readFileSync(account), previous);
      } finally {
        f.close();
      }
    });
  }
});
