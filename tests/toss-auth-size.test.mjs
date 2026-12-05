import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, price, runCli } from './toss-cli-helper.mjs';

for (const args of [['prices', 'AAPL'], ['readiness'], ['account-select']])
  test(`Toss CLI rejects malformed UTF-8 before HTTP for ${args[0]}`, async () => {
    const f = fixture();
    try {
      const selecting = args[0] === 'account-select';
      const path = join(f.directory, selecting ? 'selection.json' : 'credentials.json');
      const input = selecting
        ? { alias: 'primary', accountSeq: '741', scopes: ['holdings'], note: '\xff' }
        : { clientId: 'synthetic-client', clientSecret: 'synthetic-\xff' };
      writeFileSync(path, Buffer.from(JSON.stringify(input), 'latin1'), { mode: 0o600 });
      const result = await runCli(f, [], selecting ? [...args, path] : args);
      const code = selecting ? 'ACCOUNT_SELECTION_REQUIRED' : 'AUTH_STORAGE';
      assert.equal(result.requests.length, 0);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, `${code}\n`);
      assert.equal(JSON.parse(result.stdout).error.code, code);
    } finally {
      f.close();
    }
  });

for (const boundary of ['directory', 'worktree-file'])
  test(`Toss CLI rejects protected authentication storage below a Git ${boundary} boundary before HTTP`, async () => {
    const f = fixture();
    try {
      const repository = join(f.directory, 'repository');
      const directory = join(repository, 'nested', 'auth');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (boundary === 'directory') mkdirSync(join(repository, '.git'), { mode: 0o700 });
      else writeFileSync(join(repository, '.git'), 'gitdir: ../git/worktrees/synthetic\n');
      writeFileSync(
        join(directory, 'credentials.json'),
        JSON.stringify({ clientId: 'synthetic-client', clientSecret: 'synthetic-secret' }),
        { mode: 0o600 },
      );
      const rejected = await runCli(f, [], undefined, { TOSS_STATE_DIR: directory });
      assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
      assert.equal(rejected.stderr, 'AUTH_STORAGE\n');
      assert.equal(JSON.parse(rejected.stdout).error.code, 'AUTH_STORAGE');
      assert.equal(rejected.requests.length, 0);
      assert.deepEqual(readdirSync(directory), ['credentials.json']);
      assert.doesNotMatch(rejected.stdout + rejected.stderr, /synthetic-client|synthetic-secret/);

      const outside = await runCli(f, [{ body: { result: [price] } }]);
      assert.equal(outside.status, 0, outside.stdout + outside.stderr);
      assert.equal(outside.stderr, '');
      assert.deepEqual(JSON.parse(outside.stdout).data, [
        {
          ...price,
          priceAge: {
            seconds: null,
            thresholdSeconds: 900,
            exceedsThreshold: null,
            unavailableReason: 'timestamp_future',
          },
        },
      ]);
      assert.deepEqual(
        outside.requests.map((request) => request.path),
        ['/oauth2/token', '/api/v1/prices'],
      );
    } finally {
      f.close();
    }
  });

test('Toss CLI checks bare Git markers before opening credentials', async (t) => {
  const monitor = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const open = fs.openSync;
    const credentials = join(process.env.TOSS_STATE_DIR, 'credentials.json');
    fs.openSync = (path, ...args) => {
      if (path === credentials) fs.writeFileSync(process.env.TEST_CREDENTIALS_OPENED, '');
      return open(path, ...args);
    };
    syncBuiltinESMExports();
  `;
  for (const [kind, rejected] of [
    ['worktree', true],
    ['bare', true],
    ['HEAD only', false],
    ['objects only', false],
    ['neither marker', false],
  ]) {
    await t.test(kind, async () => {
      const f = fixture();
      try {
        const parent = join(f.directory, 'parent');
        const directory = join(parent, 'nested', 'auth');
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (kind === 'worktree' || kind === 'bare')
          execFileSync('git', ['init', '-q', ...(kind === 'bare' ? ['--bare'] : []), parent]);
        if (kind === 'HEAD only') writeFileSync(join(parent, 'HEAD'), 'ref: refs/heads/main');
        if (kind === 'objects only') mkdirSync(join(parent, 'objects'));
        writeFileSync(
          join(directory, 'credentials.json'),
          JSON.stringify({ clientId: 'synthetic-client', clientSecret: 'synthetic-secret' }),
          { mode: 0o600 },
        );
        const opened = `${f.cliTrace}.credentials-opened`;
        const result = await runCli(f, [], ['readiness'], {
          TOSS_STATE_DIR: directory,
          TEST_PLATFORM: 'darwin',
          TEST_CREDENTIALS_OPENED: opened,
          NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(monitor)}`,
        });
        assert.deepEqual(result.requests, []);
        assert.equal(result.status, rejected ? 1 : 0, result.stdout + result.stderr);
        assert.equal(existsSync(opened), !rejected);
        const output = JSON.parse(result.stdout);
        if (rejected) {
          assert.equal(output.error.code, 'AUTH_STORAGE');
          assert.equal(result.stderr.trim(), 'AUTH_STORAGE');
        } else {
          assert.deepEqual(output.data, [{ readiness: 'ready', token: 'missing', reasons: [] }]);
          assert.equal(result.stderr, '');
        }
      } finally {
        f.close();
      }
    });
  }
});

test('Toss CLI rejects an oversized issued token and preserves unknown issuance for the next execution', async () => {
  const f = fixture();
  const token = 'x'.repeat(17000);
  try {
    const first = await runCli(f, [], undefined, {
      TEST_AUTH_STEPS: JSON.stringify([
        { body: { access_token: token, token_type: 'Bearer', expires_in: 86400 } },
      ]),
    });
    assert.equal(first.status, 1);
    assert.equal(first.stderr, 'AUTH_RESPONSE_INVALID\n');
    assert.equal(JSON.parse(first.stdout).error.code, 'AUTH_RESPONSE_INVALID');
    assert.equal(first.requests.length, 1);
    assert.equal(first.requests[0].path, '/oauth2/token');
    const stored = readFileSync(join(f.directory, 'state.json'));
    assert.ok(stored.length <= 16384);
    assert.equal(JSON.parse(stored).pending, true);
    assert.equal(JSON.parse(stored).token, undefined);
    const second = await runCli(f);
    assert.equal(second.status, 1);
    assert.equal(second.stderr, 'AUTH_ISSUANCE_UNKNOWN\n');
    assert.equal(JSON.parse(second.stdout).error.code, 'AUTH_ISSUANCE_UNKNOWN');
    assert.equal(second.requests.length, 1);
    assert.doesNotMatch(first.stdout + first.stderr + second.stdout + second.stderr, /x{100}/);
  } finally {
    f.close();
  }
});

test('Toss CLI applies the 16384-byte limit to the whole UTF-8 state including metadata', async () => {
  for (const bytes of [16383, 16384, 16385]) {
    const f = fixture();
    const token = 'boundary-token';
    try {
      const initial = await runCli(f);
      assert.equal(initial.status, 0, initial.stdout + initial.stderr);
      const path = join(f.directory, 'state.json');
      const state = JSON.parse(readFileSync(path, 'utf8'));
      const issuedToken = state.token;
      delete state.token;
      state.note = '';
      const candidate = {
        ...state,
        token: { ...issuedToken, value: token },
      };
      const padding = bytes - Buffer.byteLength(JSON.stringify(candidate));
      state.note = '한'.repeat(Math.floor(padding / 3)) + 'x'.repeat(padding % 3);
      const input = JSON.stringify(state);
      assert.ok(input.length < Buffer.byteLength(input));
      assert.ok(Buffer.byteLength(input) < 16384);
      writeFileSync(path, input);
      const issued = await runCli(
        f,
        [{ expectedToken: token, body: { result: [price] } }],
        undefined,
        {
          TEST_AUTH_STEPS: JSON.stringify([
            { body: { access_token: token, token_type: 'Bearer', expires_in: 86400 } },
          ]),
        },
      );
      const stored = readFileSync(path);
      assert.equal(issued.status, bytes <= 16384 ? 0 : 1, issued.stdout + issued.stderr);
      assert.equal(issued.stderr, bytes <= 16384 ? '' : 'AUTH_RESPONSE_INVALID\n');
      if (bytes <= 16384) {
        assert.equal(Buffer.byteLength(stored), bytes);
        assert.equal(JSON.parse(stored).token.value, token);
        const reused = await runCli(f, [{ expectedToken: token, body: { result: [price] } }]);
        assert.equal(reused.status, 0, reused.stdout + reused.stderr);
        assert.equal(reused.stderr, '');
        assert.equal(reused.requests.filter((request) => request.method === 'POST').length, 2);
      } else {
        assert.equal(JSON.parse(issued.stdout).error.code, 'AUTH_RESPONSE_INVALID');
        assert.ok(stored.length <= 16384);
        assert.equal(JSON.parse(stored).pending, true);
        assert.equal(JSON.parse(stored).token, undefined);
        const blocked = await runCli(f);
        assert.equal(JSON.parse(blocked.stdout).error.code, 'AUTH_ISSUANCE_UNKNOWN');
        assert.equal(blocked.status, 1);
        assert.equal(blocked.stderr, 'AUTH_ISSUANCE_UNKNOWN\n');
        assert.equal(blocked.requests.length, 3);
      }
      assert.doesNotMatch(issued.stdout + issued.stderr, /boundary-token/);
    } finally {
      f.close();
    }
  }
});

for (const operation of ['reuse', 'cooldown'])
  test(`exact-limit token state preserves ${operation} when reservation digits grow`, async () => {
    const f = fixture();
    try {
      const initial = await runCli(f, [], undefined, { TEST_SHARED_CLOCK_START_NS: '1000000000' });
      assert.equal(initial.status, 0, initial.stdout + initial.stderr);
      const path = join(f.directory, 'state.json');
      const state = JSON.parse(readFileSync(path, 'utf8'));
      const issuedToken = state.token;
      delete state.token;
      const candidate = {
        ...state,
        token: { ...issuedToken, value: '' },
      };
      const token = 'x'.repeat(16384 - Buffer.byteLength(JSON.stringify(candidate)));
      writeFileSync(path, JSON.stringify(state));
      const issued = await runCli(
        f,
        [{ expectedToken: token, body: { result: [price] } }],
        undefined,
        {
          TEST_SHARED_CLOCK_START_NS: '3000000000',
          TEST_AUTH_STEPS: JSON.stringify([
            { body: { access_token: token, token_type: 'Bearer', expires_in: 86400 } },
          ]),
        },
      );
      assert.equal(issued.status, 0, issued.stdout + issued.stderr);
      assert.equal(readFileSync(path).length, 16384);
      const next = await runCli(
        f,
        [
          {
            expectedToken: token,
            status: operation === 'cooldown' ? 429 : 200,
            headers: operation === 'cooldown' ? { 'Retry-After': '80' } : {},
            body: { result: [price] },
          },
        ],
        undefined,
        { TEST_SHARED_CLOCK_START_NS: operation === 'cooldown' ? '6000000000' : '98000000000' },
      );
      assert.equal(next.status, operation === 'cooldown' ? 1 : 0, next.stdout + next.stderr);
      assert.equal(next.stderr, operation === 'cooldown' ? 'TIMEOUT\n' : '');
      assert.equal(readFileSync(path).length, 16384);
      assert.equal(next.requests.filter((request) => request.method === 'POST').length, 2);
      if (operation === 'cooldown') {
        const early = await runCli(f, [], undefined, { TEST_SHARED_CLOCK_START_NS: '6000000000' });
        assert.equal(early.status, 1, early.stdout + early.stderr);
        assert.equal(early.stderr, 'TIMEOUT\n');
        assert.equal(early.requests.length, next.requests.length);
      }
    } finally {
      f.close();
    }
  });

for (const source of ['credentials', 'selection'])
  for (const size of [16384, 16385, 'growth'])
    test(`protected ${source} input at ${size} preserves the CLI size and error contract`, async () => {
      const f = fixture();
      try {
        const path = join(f.directory, source + '.json');
        const selection = { alias: 'primary', accountSeq: '741', scopes: ['holdings'] };
        const json =
          source === 'credentials' ? readFileSync(path, 'utf8') : JSON.stringify(selection);
        writeFileSync(path, json.padEnd(size === 'growth' ? 16384 : size), { mode: 0o600 });
        const growth = size === 'growth';
        const result = await runCli(
          f,
          [],
          source === 'selection' ? ['account-select', path] : undefined,
          growth
            ? {
                NODE_OPTIONS:
                  '--import=' + new URL('./toss-protected-file-growth.mjs', import.meta.url).href,
                TEST_GROW_FILE: path,
              }
            : {},
        );
        if (growth) assert.equal(Number(readFileSync(path + '.bytes', 'utf8')), 16385);
        if (size === 16384) {
          assert.equal(result.status, 0, result.stdout + result.stderr);
          assert.equal(result.stderr, '');
        } else {
          const code = source === 'selection' ? 'ACCOUNT_SELECTION_REQUIRED' : 'AUTH_STORAGE';
          assert.equal(result.status, 1);
          assert.equal(result.stderr, `${code}\n`);
          assert.equal(JSON.parse(result.stdout).error.code, code);
          assert.equal(result.requests.length, 0);
        }
      } finally {
        f.close();
      }
    });
