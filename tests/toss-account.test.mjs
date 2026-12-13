import assert from 'node:assert/strict';
import { chmodSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, runAccountCli, runCli, selectAccount, waitForFile } from './toss-cli-helper.mjs';

function selection(
  f,
  accountSeq = 741,
  scopes = ['holdings', 'buying-power'],
  alias = 'primary',
  extra,
) {
  const path = join(f.directory, 'selection-input.json');
  writeFileSync(path, JSON.stringify({ accountSeq, alias, scopes }), { mode: 0o600 });
  return runCli(f, [], ['account-select', path], extra);
}
const accounts = {
  path: '/api/v1/accounts',
  body: {
    result: [
      { accountSeq: 741, accountNo: '99887766554', accountType: 'BROKERAGE' },
      { accountSeq: 852, accountNo: '11223344556', accountType: 'BROKERAGE' },
    ],
  },
};
const buying = {
  path: '/api/v1/buying-power',
  body: { result: { currency: 'USD', cashBuyingPower: '3500.5000' } },
};

test('account queries use the latest protected selection when an open file is replaced', async (t) => {
  for (const [scenario, code] of [
    ['allowed', null],
    ['scope removed', 'ACCOUNT_SCOPE_DENIED'],
    ['second replacement', 'ACCOUNT_SELECTION_REQUIRED'],
  ]) {
    await t.test(scenario, async () => {
      const f = fixture();
      try {
        assert.equal((await selection(f)).status, 0);
        const previous = JSON.parse(readFileSync(join(f.directory, 'account.json')));
        const latest = {
          ...previous,
          accountSeq: '852',
          alias: 'secondary',
          scopes: scenario === 'scope removed' ? ['holdings'] : ['buying-power'],
        };
        const replacements = scenario === 'second replacement' ? 2 : 1;
        for (let attempt = 0; attempt < replacements; attempt++)
          writeFileSync(`${f.cliTrace}.replace-${attempt}`, JSON.stringify(latest), {
            mode: 0o600,
          });
        const result = await runCli(
          f,
          code === null ? [accounts, buying] : [],
          ['buying-power', 'USD'],
          {
            NODE_OPTIONS: `--import=${new URL('./toss-protected-file-replace.mjs', import.meta.url).href}`,
            TEST_REPLACE_FILENAME: 'account.json',
            TEST_REPLACE_COUNT: String(replacements),
          },
        );
        const out = JSON.parse(result.stdout);
        assert.equal(result.status, code === null ? 0 : 1, result.stdout);
        if (code === null) {
          assert.equal(result.stderr, '');
          assert.equal(out.source.accountAlias, 'secondary');
          assert.deepEqual(
            result.requests.map(({ path, account }) => [path, account]),
            [
              ['/oauth2/token', undefined],
              ['/api/v1/accounts', undefined],
              ['/api/v1/buying-power', '852'],
            ],
          );
        } else {
          assert.equal(out.error.code, code);
          assert.equal(result.stderr.trim(), code);
          assert.deepEqual(result.requests, []);
        }
      } finally {
        f.close();
      }
    });
  }
});

test('one account snapshot pins both the account and scopes until the next collection', async (t) => {
  const f = fixture();
  t.after(f.close);
  assert.equal((await selection(f)).status, 0);
  const gate = join(f.directory, 'holdings-gate');
  const run = runCli(
    f,
    [accounts, { ...holdings(overview), gate: true }, accounts, buying],
    ['account-snapshot'],
    { TEST_GATE: gate, TEST_REAL_CLOCK: '1' },
  );
  try {
    await waitForFile(gate + '.ready', run);
    assert.equal((await selection(f, 852, ['buying-power'])).status, 0);
  } finally {
    writeFileSync(gate, '');
  }
  const first = await run;
  assert.equal(first.status, 0, first.stdout);
  const financial = (requests) =>
    requests.filter((r) => ['/api/v1/holdings', '/api/v1/buying-power'].includes(r.path));
  assert.deepEqual(
    financial(first.requests).map((r) => r.account),
    ['741', '741'],
  );
  const next = await runCli(f, [accounts, buying], ['account-snapshot'], { TEST_REAL_CLOCK: '1' });
  assert.deepEqual(
    financial(next.requests)
      .slice(2)
      .map((r) => [r.path, r.account]),
    [['/api/v1/buying-power', '852']],
  );
  assert.match(next.stdout, /ACCOUNT_SCOPE_DENIED/);
});

for (const [label, validHoldings, response] of [
  ['empty list', true, () => ({ ...overview, items: [] })],
  [
    'KR holdings only',
    true,
    () => ({ ...overview, items: [{ ...holding, marketCountry: 'KR', currency: 'KRW' }] }),
  ],
  ['invalid response', false, () => null],
  ['summary with invalid rows', false, () => ({ ...overview, items: [{}] })],
]) {
  test(`account snapshot retains an empty holdings observation only when valid (${label})`, async (t) => {
    const f = fixture();
    t.after(f.close);
    assert.equal((await selection(f, 741, ['holdings'])).status, 0);
    const r = await runAccountCli(f, [accounts, holdings(response())], ['account-snapshot']);
    const out = JSON.parse(r.stdout);
    assert.equal(r.status, validHoldings ? 2 : 1, r.stdout);
    if (validHoldings) {
      assert.equal(out.status, 'partial');
      assert.deepEqual(out.data[0].holdings.value, { rows: [], partial: false });
    } else {
      assert.equal(out.status, 'error');
      assert.deepEqual(out.data, []);
      assert.deepEqual(out.omissions, [
        { field: 'holdings', reason: 'RESPONSE_INVALID' },
        { field: 'buying-power', reason: 'ACCOUNT_SCOPE_DENIED' },
      ]);
    }
  });
}

test('only financial requests receive the selected account header, including auth recovery', async () => {
  const expired = { status: 401, body: { error: { code: 'expired-token' } } };
  for (const [steps, expected] of [
    [
      [accounts, buying],
      [
        ['POST', '/oauth2/token', undefined],
        ['GET', '/api/v1/accounts', undefined],
        ['GET', '/api/v1/buying-power', '852'],
      ],
    ],
    [
      [{ ...accounts, ...expired }, accounts, buying],
      [
        ['POST', '/oauth2/token', undefined],
        ['GET', '/api/v1/accounts', undefined],
        ['POST', '/oauth2/token', undefined],
        ['GET', '/api/v1/accounts', undefined],
        ['GET', '/api/v1/buying-power', '852'],
      ],
    ],
    [
      [accounts, { ...buying, ...expired }, buying],
      [
        ['POST', '/oauth2/token', undefined],
        ['GET', '/api/v1/accounts', undefined],
        ['GET', '/api/v1/buying-power', '852'],
        ['POST', '/oauth2/token', undefined],
        ['GET', '/api/v1/buying-power', '852'],
      ],
    ],
  ]) {
    const f = fixture();
    try {
      const selected = await selection(f, 852, ['buying-power'], 'secondary');
      assert.equal(selected.status, 0, selected.stdout + selected.stderr);
      const result = await runCli(f, steps, ['buying-power', 'USD']);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.stderr, '');
      assert.deepEqual(JSON.parse(result.stdout).data, [buying.body.result]);
      assert.equal(JSON.parse(result.stdout).source.accountAlias, 'secondary');
      assert.deepEqual(
        result.requests.map(({ method, path, account }) => [method, path, account]),
        expected,
      );
      assert.doesNotMatch(
        result.stdout + result.stderr,
        /741|852|99887766554|11223344556|synthetic-secret|synthetic-token/,
      );
    } finally {
      f.close();
    }
  }
});

test('masking a scope in the success response preserves the previous selection bytes', async (t) => {
  const f = fixture('buying-power');
  t.after(f.close);
  const original = await selection(f, 741, ['holdings']);
  assert.equal(original.status, 0, original.stdout + original.stderr);
  const account = join(f.directory, 'account.json');
  const before = readFileSync(account);
  const rejected = await selection(f, 852, ['buying-power'], 'secondary');
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  assert.deepEqual(JSON.parse(rejected.stdout).error, { code: 'SENSITIVE_OUTPUT' });
  assert.equal(rejected.stderr, 'SENSITIVE_OUTPUT\n');
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /buying-power|852/);
  assert.deepEqual(rejected.requests, []);
  assert.deepEqual(readFileSync(account), before);
});

test('saved selection reports success after the deadline and is used by the next CLI', async () => {
  const f = fixture();
  try {
    await selection(f);
    const selected = await selection(f, 852, ['buying-power'], 'secondary', {
      TEST_ACCOUNT_SAVED_ELAPSED: '1',
    });
    assert.equal(selected.status, 0, selected.stdout + selected.stderr);
    assert.equal(JSON.parse(selected.stdout).status, 'success');
    assert.deepEqual(JSON.parse(selected.stdout).data, [
      { alias: 'secondary', scopes: ['buying-power'] },
    ]);
    assert.equal(selected.stderr, '');
    assert.equal(selected.requests.length, 0);
    const next = await runCli(f, [accounts, buying], ['buying-power', 'USD']);
    assert.equal(next.status, 0, next.stdout + next.stderr);
    assert.equal(JSON.parse(next.stdout).source.accountAlias, 'secondary');
    assert.equal(next.requests.at(-1).account, '852');
    const denied = await runCli(f, [], ['holdings']);
    assert.equal(JSON.parse(denied.stdout).error.code, 'ACCOUNT_SCOPE_DENIED');
    assert.doesNotMatch(selected.stdout + selected.stderr, /852|synthetic-secret|synthetic-token/);
  } finally {
    f.close();
  }
});

test('deadline before account save preserves the previous selection for the next CLI', async () => {
  const f = fixture();
  try {
    await selection(f);
    const rejected = await selection(f, 852, ['holdings'], 'secondary', {
      TEST_ACCOUNT_LOCK_ELAPSED: '1',
    });
    assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
    assert.equal(JSON.parse(rejected.stdout).error.code, 'TIMEOUT');
    assert.deepEqual(JSON.parse(rejected.stdout).data, []);
    assert.equal(rejected.requests.length, 0);
    const next = await runCli(f, [accounts, buying], ['buying-power', 'USD']);
    assert.equal(next.status, 0, next.stdout + next.stderr);
    assert.equal(JSON.parse(next.stdout).source.accountAlias, 'primary');
    assert.equal(next.requests.at(-1).account, '741');
  } finally {
    f.close();
  }
});

test('account selection rejects unreadable protection modes before replacing the saved selection', async (t) => {
  for (const setting of ['TEST_CLI_UMASK', 'TEST_TEMP_FILE_UMASK']) {
    await t.test(setting, async () => {
      const f = fixture();
      try {
        assert.equal((await selection(f)).status, 0);
        const path = join(f.directory, 'account.json');
        const original = readFileSync(path);
        const failed = await selection(f, 852, ['buying-power'], 'secondary', {
          [setting]: String(0o200),
        });
        assert.equal(failed.status, 1, failed.stdout);
        assert.equal(JSON.parse(failed.stdout).error.code, 'AUTH_STORAGE');
        assert.equal(failed.requests.length, 0);
        assert.deepEqual(readFileSync(path), original);
        const first = await runCli(f, [], undefined, { [setting]: String(0o200) });
        assert.equal(first.status, 1, first.stdout);
        assert.equal(JSON.parse(first.stdout).error.code, 'AUTH_STORAGE');
        assert.equal(first.requests.length, 0);
        assert.ok(
          !readdirSync(f.directory).some((name) => name.endsWith('.lock') || name.endsWith('.tmp')),
        );
        assert.equal((await selection(f, 852, ['buying-power'], 'secondary')).status, 0);
      } finally {
        f.close();
      }
    });
  }
});

test('account save failures report safe errors without rolling back published selections', async () => {
  for (const phase of ['rename', 'directory-sync']) {
    const f = fixture();
    try {
      await selection(f);
      const failed = await selection(f, 852, ['buying-power'], 'secondary', {
        TEST_FAIL_ACCOUNT_SAVE: phase,
      });
      assert.equal(failed.status, 1, failed.stdout + failed.stderr);
      assert.equal(JSON.parse(failed.stdout).status, 'error');
      assert.equal(JSON.parse(failed.stdout).error.code, 'AUTH_STORAGE');
      assert.deepEqual(JSON.parse(failed.stdout).data, []);
      assert.equal(failed.stderr, 'AUTH_STORAGE\n');
      assert.equal(failed.requests.length, 0);
      assert.doesNotMatch(failed.stdout + failed.stderr, /852|synthetic-secret|synthetic-token/);
      const next = await runCli(f, [accounts, buying], ['buying-power', 'USD']);
      assert.equal(next.status, 0, next.stdout + next.stderr);
      assert.equal(
        JSON.parse(next.stdout).source.accountAlias,
        phase === 'rename' ? 'primary' : 'secondary',
      );
      assert.equal(next.requests.at(-1).account, phase === 'rename' ? '741' : '852');
    } finally {
      f.close();
    }
  }
});

test('a saved default account remains selected when only lock cleanup fails', async () => {
  const f = fixture();
  try {
    await selection(f);
    const selected = await selection(f, 852, ['buying-power'], 'secondary', {
      TEST_FAIL_LOCK_RELEASE: 'account.lock',
    });
    assert.equal(selected.status, 0, selected.stdout + selected.stderr);
    assert.deepEqual(JSON.parse(selected.stdout).data, [
      { alias: 'secondary', scopes: ['buying-power'] },
    ]);
    assert.equal(JSON.parse(selected.stdout).status, 'success');
    assert.equal(selected.stderr, 'ACCOUNT_LOCK_CLEANUP_FAILED\n');
    assert.equal(selected.requests.length, 0);

    const ready = await runCli(f, [], ['readiness']);
    assert.equal(ready.status, 1, ready.stdout);
    assert.deepEqual(JSON.parse(ready.stdout).data[0].reasons, ['LOCK_PRESENT']);
    assert.equal(ready.requests.length, 0);

    const next = await runCli(f, [accounts, buying], ['buying-power', 'USD']);
    assert.equal(next.status, 0, next.stdout + next.stderr);
    assert.equal(JSON.parse(next.stdout).source.accountAlias, 'secondary');
    assert.equal(next.requests.at(-1).account, '852');
    const denied = await runCli(f, [], ['holdings']);
    assert.equal(JSON.parse(denied.stdout).error.code, 'ACCOUNT_SCOPE_DENIED');
    assert.deepEqual(denied.requests, next.requests);
  } finally {
    f.close();
  }
});

test('other lock release failures still fail their CLI operation', async () => {
  const f = fixture();
  try {
    const result = await runCli(f, [], ['prices', 'DEMO'], {
      TEST_FAIL_LOCK_RELEASE: 'client.lock',
    });
    assert.equal(result.status, 1, result.stdout);
    assert.equal(JSON.parse(result.stdout).error.code, 'AUTH_STORAGE');
    assert.equal(result.stderr, 'AUTH_STORAGE\n');
  } finally {
    f.close();
  }
});

test('explicit account selection persists scopes and uses only selected account header', async () => {
  const f = fixture();
  try {
    const selected = await selection(f);
    assert.equal(selected.status, 0, selected.stdout);
    assert.equal(selected.stderr, '');
    assert.deepEqual(JSON.parse(selected.stdout).data, [
      { alias: 'primary', scopes: ['holdings', 'buying-power'] },
    ]);
    assert.equal(selected.requests.length, 0);
    const result = await runCli(f, [accounts, buying], ['buying-power', 'USD']);
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).data, [
      { currency: 'USD', cashBuyingPower: '3500.5000' },
    ]);
    assert.equal(JSON.parse(result.stdout).source.accountAlias, 'primary');
    assert.equal(result.requests.at(-1).account, '741');
    assert.equal(result.requests.at(-1).query, '?currency=USD');
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /741|852|99887766554|11223344556|synthetic-secret|synthetic-token/,
    );
  } finally {
    f.close();
  }
});

const holding = {
  symbol: 'AAPL',
  name: 'Apple',
  marketCountry: 'US',
  currency: 'USD',
  quantity: '0.1250',
  lastPrice: '200.00',
  averagePurchasePrice: '180.0000',
  marketValue: { purchaseAmount: '22.5000', amount: '25.00', amountAfterCost: '24.90' },
  profitLoss: { amount: '2.50', amountAfterCost: '2.40', rate: '0.1111', rateAfterCost: '0.1066' },
  dailyProfitLoss: { amount: '-0.25', rate: '-0.01' },
  cost: { commission: '0', tax: null },
};
const overview = {
  totalPurchaseAmount: { krw: '0', usd: '22.5000' },
  marketValue: { amount: { krw: '0', usd: '25.00' }, amountAfterCost: { krw: '0', usd: '24.90' } },
  profitLoss: {
    amount: { krw: '0', usd: '2.50' },
    amountAfterCost: { krw: '0', usd: '2.40' },
    rate: '0.1111',
    rateAfterCost: '0.1066',
  },
  dailyProfitLoss: { amount: { krw: '0', usd: '-0.25' }, rate: '-0.01' },
  items: [holding],
};
const holdings = (result) => ({ path: '/api/v1/holdings', body: { result } });

test('holdings symbol filter rejects other securities while preserving usable summaries', async () => {
  const other = { ...holding, symbol: 'MSFT', name: 'Microsoft' };
  for (const [rows, expected, omissions] of [
    [[holding], [holding], []],
    [[other, holding], [holding], [{ index: 0, reason: 'invalid_item' }]],
    [[other], [], [{ index: 0, reason: 'invalid_item' }]],
  ]) {
    const f = fixture();
    try {
      const selected = await selection(f);
      assert.equal(selected.status, 0, selected.stdout + selected.stderr);
      const result = await runCli(
        f,
        [accounts, holdings({ ...overview, items: rows })],
        ['holdings', 'AAPL'],
      );
      const output = JSON.parse(result.stdout);
      assert.equal(result.status, omissions.length ? 2 : 0, result.stdout + result.stderr);
      assert.equal(result.stderr, '');
      assert.equal(output.status, omissions.length ? 'partial' : 'success');
      assert.deepEqual(output.data, [{ ...overview, items: expected }]);
      assert.deepEqual(output.omissions, omissions);
      assert.equal(result.requests.at(-1).path, '/api/v1/holdings');
      assert.equal(result.requests.at(-1).query, '?symbol=AAPL');
      assert.equal(result.requests.at(-1).account, '741');
      assert.doesNotMatch(
        result.stdout + result.stderr,
        /accountSeq|accountNo|99887766554|11223344556|synthetic-secret|synthetic-token/,
      );
    } finally {
      f.close();
    }
  }
});

test('holdings preserves official monetary fields and filters unknown identifiers', async () => {
  const f = fixture();
  try {
    await selection(f);
    const result = await runCli(
      f,
      [
        accounts,
        holdings({
          ...overview,
          accountNo: '99887766554',
          items: [{ ...holding, accountSeq: 741 }],
        }),
      ],
      ['holdings', 'AAPL'],
    );
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).data, [overview]);
    assert.equal(result.requests.at(-1).account, '741');
    assert.equal(result.requests.at(-1).query, '?symbol=AAPL');
    assert.doesNotMatch(result.stdout, /accountNo|accountSeq|99887766554/);
  } finally {
    f.close();
  }
});

test('missing, invalid, changed and unpermitted account selections never use first account', async () => {
  const f = fixture();
  try {
    const missing = await runCli(f, [], ['holdings']);
    assert.equal(JSON.parse(missing.stdout).error.code, 'ACCOUNT_SELECTION_REQUIRED');
    assert.equal(missing.requests.length, 0);
    await selection(f, 741, ['holdings']);
    const denied = await runCli(f, [], ['buying-power', 'USD']);
    assert.equal(JSON.parse(denied.stdout).error.code, 'ACCOUNT_SCOPE_DENIED');
    assert.equal(denied.requests.length, 0);
    await selection(f, 963);
    const invalid = await runCli(f, [accounts], ['holdings']);
    assert.equal(JSON.parse(invalid.stdout).error.code, 'ACCOUNT_SELECTION_REQUIRED');
    assert.equal(invalid.requests.at(-1).path, '/api/v1/accounts');
    await selection(f, 852, ['buying-power'], 'secondary');
    const changed = await runCli(f, [accounts, buying], ['buying-power', 'USD']);
    assert.equal(changed.status, 0, changed.stdout);
    assert.equal(changed.requests.at(-1).account, '852');
    assert.equal(JSON.parse(changed.stdout).source.accountAlias, 'secondary');
    const again = await runCli(f, [accounts, buying], ['buying-power', 'USD']);
    assert.equal(again.status, 0);
    assert.equal(again.requests.at(-1).account, '852');
  } finally {
    f.close();
  }
});

test('normal empty holdings, nullable optional decimals, invalid rows and summaries are distinct', async () => {
  const f = fixture();
  try {
    await selection(f);
    const empty = {
      totalPurchaseAmount: { krw: '0', usd: null },
      marketValue: { amount: { krw: '0' }, amountAfterCost: { krw: '0', usd: null } },
      profitLoss: {
        amount: { krw: '0', usd: null },
        amountAfterCost: { krw: '0' },
        rate: '0',
        rateAfterCost: '0',
      },
      dailyProfitLoss: { amount: { krw: '0' }, rate: '0' },
      items: [],
    };
    const normal = await runCli(f, [accounts, holdings(empty)], ['holdings']);
    assert.equal(normal.status, 0, normal.stdout);
    assert.deepEqual(JSON.parse(normal.stdout).data, [empty]);
    const partial = await runCli(
      f,
      [
        accounts,
        holdings({
          ...overview,
          profitLoss: null,
          items: [holding, { ...holding, quantity: null }],
        }),
      ],
      ['holdings'],
    );
    assert.equal(partial.status, 2, partial.stdout);
    const output = JSON.parse(partial.stdout);
    assert.deepEqual(output.data[0].items, [holding]);
    assert.equal('profitLoss' in output.data[0], false);
    assert.deepEqual(output.omissions, [
      { index: 1, reason: 'invalid_item' },
      { field: 'profitLoss', reason: 'invalid_summary' },
    ]);
    const invalid = await runCli(
      f,
      [accounts, holdings({ ...overview, items: [{ ...holding, averagePurchasePrice: 180 }] })],
      ['holdings'],
    );
    assert.equal(invalid.status, 2);
    assert.deepEqual(JSON.parse(invalid.stdout).data[0].items, []);
    assert.equal(JSON.parse(invalid.stdout).data[0].totalPurchaseAmount.usd, '22.5000');
    const noTax = structuredClone(overview);
    delete noTax.items[0].cost.tax;
    const omitted = await runCli(f, [accounts, holdings(noTax)], ['holdings']);
    assert.equal(omitted.status, 0);
    assert.equal('tax' in JSON.parse(omitted.stdout).data[0].items[0].cost, false);
  } finally {
    f.close();
  }
});

test('invalid account query inputs precede missing authentication storage (characterization)', async (t) => {
  const f = fixture();
  t.after(f.close);
  for (const args of [
    ['holdings', 'AAPL', 'extra'],
    ['buying-power', 'usd'],
    ['transactions', '2026-11-02', '2026-11-01'],
    ['orders', 'INVALID'],
    ['conditional-orders', 'INVALID'],
  ]) {
    const result = await runCli(f, [], args, { TOSS_STATE_DIR: join(f.directory, 'missing') });
    assert.equal(result.status, 1, result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).error, { code: 'INPUT_INVALID' });
    assert.equal(result.stderr, 'INPUT_INVALID\n');
    assert.deepEqual(result.requests, []);
  }
});

test('account inputs reject cursor reuse, unsupported filters and malformed selection before HTTP', async () => {
  const f = fixture();
  try {
    for (const args of [
      ['holdings', 'AAPL', 'cursor=X'],
      ['holdings', 'cursor=X'],
      ['buying-power'],
      ['buying-power', 'usd'],
      ['buying-power', 'USD', 'cursor=X'],
      ['account-select'],
      ['account-select', '/unused', 'extra'],
    ]) {
      const result = await runCli(f, [], args);
      assert.equal(result.status, 1, result.stdout);
      assert.equal(JSON.parse(result.stdout).error.code, 'INPUT_INVALID');
      assert.equal(result.requests.length, 0);
    }
    for (const seq of ['9223372036854775808', '-9223372036854775809', 'not-an-id', 1.5]) {
      const result = await selection(f, seq);
      assert.equal(JSON.parse(result.stdout).error.code, 'ACCOUNT_SELECTION_REQUIRED');
    }
    for (const scopes of [[], ['submit-order'], ['holdings', 'holdings']]) {
      const result = await selection(f, 741, scopes);
      assert.equal(JSON.parse(result.stdout).error.code, 'ACCOUNT_SELECTION_REQUIRED');
    }
  } finally {
    f.close();
  }
});

test('buying power preserves zero and rejects missing, null, numeric or mismatched currency', async () => {
  const f = fixture();
  try {
    await selection(f);
    for (const value of [
      { currency: 'KRW', cashBuyingPower: '0' },
      { currency: 'EUR', cashBuyingPower: '0.0001' },
    ]) {
      const result = await runCli(
        f,
        [accounts, { ...buying, body: { result: value } }],
        ['buying-power', value.currency],
      );
      assert.equal(result.status, 0, result.stdout);
      assert.deepEqual(JSON.parse(result.stdout).data, [value]);
    }
    for (const value of [
      { currency: 'USD' },
      { currency: 'USD', cashBuyingPower: null },
      { currency: 'USD', cashBuyingPower: 0 },
      { currency: 'KRW', cashBuyingPower: '1' },
    ]) {
      const result = await runCli(
        f,
        [accounts, { ...buying, body: { result: value } }],
        ['buying-power', 'USD'],
      );
      assert.equal(result.status, 1, result.stdout);
      assert.equal(JSON.parse(result.stdout).error.code, 'RESPONSE_INVALID');
    }
  } finally {
    f.close();
  }
});

test('account HTTP errors stay errors and recovery retains selected account header', async () => {
  const f = fixture();
  try {
    await selection(f);
    for (const [status, code, expected] of [
      [403, 'permission-denied', 'PERMISSION_DENIED'],
      [401, 'invalid-token', 'AUTH_FAILED'],
      [404, 'account-not-found', 'ACCOUNT_SELECTION_REQUIRED'],
      [400, 'unsupported-currency', 'UNSUPPORTED'],
    ]) {
      const result = await runCli(
        f,
        [
          accounts,
          {
            ...buying,
            status,
            body: { error: { code, message: '99887766554', data: { accountSeq: 741 } } },
          },
        ],
        ['buying-power', 'USD'],
      );
      assert.equal(result.status, 1, result.stdout);
      assert.equal(JSON.parse(result.stdout).error.code, expected);
      assert.equal(JSON.parse(result.stdout).source.accountAlias, 'primary');
      assert.equal(JSON.parse(result.stdout).source.currency, 'USD');
      assert.equal(JSON.parse(result.stdout).source.scope, 'cash_based_excluding_margin');
      assert.match(result.stderr, new RegExp(expected));
      assert.doesNotMatch(result.stdout + result.stderr, /99887766554|accountSeq/);
    }
    const unavailable = await runCli(
      f,
      [{ ...accounts, status: 403, body: { error: { code: 'ip-not-allowed' } } }],
      ['buying-power', 'USD'],
    );
    assert.equal(JSON.parse(unavailable.stdout).error.code, 'PERMISSION_DENIED');
    assert.equal(JSON.parse(unavailable.stdout).source.accountAlias, 'primary');
    assert.equal(JSON.parse(unavailable.stdout).source.currency, 'USD');
    assert.equal(JSON.parse(unavailable.stdout).source.scope, 'cash_based_excluding_margin');
    writeFileSync(f.trace, '');
    const result = await runCli(
      f,
      [accounts, { ...buying, status: 401, body: { error: { code: 'expired-token' } } }, buying],
      ['buying-power', 'USD'],
    );
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(
      result.requests.filter((r) => r.path === '/api/v1/buying-power').map((r) => r.account),
      ['741', '741'],
    );
    assert.ok(
      result.requests.every((r) => r.method === (r.path === '/oauth2/token' ? 'POST' : 'GET')),
    );
  } finally {
    f.close();
  }
});

test('financial responses are not saved and selection is bound to client credentials', async () => {
  const { readFileSync, readdirSync, statSync, chmodSync } = await import('node:fs');
  const f = fixture();
  try {
    await selection(f);
    const before = readdirSync(f.directory).sort();
    const result = await runCli(f, [accounts, holdings(overview)], ['holdings']);
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(readdirSync(f.directory).sort(), [...before, 'state.json'].sort());
    assert.doesNotMatch(
      readFileSync(join(f.directory, 'state.json'), 'utf8'),
      /Apple|quantity|22\.5000|cashBuyingPower|99887766554/,
    );
    assert.equal(statSync(join(f.directory, 'account.json')).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(join(f.directory, 'account.json'), 'utf8')).scopes, [
      'holdings',
      'buying-power',
    ]);
    chmodSync(join(f.directory, 'account.json'), 0o644);
    const unprotected = await runCli(f, [], ['holdings']);
    assert.equal(JSON.parse(unprotected.stdout).error.code, 'ACCOUNT_SELECTION_REQUIRED');
    chmodSync(join(f.directory, 'account.json'), 0o600);
    writeFileSync(
      join(f.directory, 'credentials.json'),
      JSON.stringify({ clientId: 'synthetic-client', clientSecret: 'replacement-secret' }),
      { mode: 0o600 },
    );
    writeFileSync(f.trace, '');
    const changed = await runCli(f, [], ['holdings']);
    assert.equal(JSON.parse(changed.stdout).error.code, 'ACCOUNT_SELECTION_REQUIRED');
    assert.equal(changed.requests.length, 0);
  } finally {
    f.close();
  }
});

test('credential changes invalidate prior account page contexts after reselection', async (t) => {
  for (const [command, args, key] of [
    ['transactions', ['2026-09-01', '2026-10-31'], 'transactions'],
    ['orders', ['CLOSED'], 'orders'],
    ['conditional-orders', ['CLOSED'], 'conditionalOrders'],
  ]) {
    for (const field of ['clientId', 'clientSecret']) {
      await t.test(`${command}: ${field}`, async () => {
        const f = fixture();
        const changed = fixture();
        try {
          const selected = await selectAccount(f, 741, [command]);
          assert.equal(selected.status, 0, selected.stdout);
          const first = await runAccountCli(
            f,
            [
              accounts,
              {
                path: `/api/v1/${command}`,
                body: { result: { [key]: [], hasNext: true, nextCursor: 'next-page' } },
              },
            ],
            [command, ...args],
          );
          assert.equal(first.status, 2, first.stdout);
          const { page } = JSON.parse(first.stdout);
          const continuation = [
            command,
            ...args,
            `cursor=${page.nextCursor}`,
            `context=${page.context}`,
          ];
          const valid = await runAccountCli(
            f,
            [
              accounts,
              {
                path: `/api/v1/${command}`,
                body: { result: { [key]: [], hasNext: false, nextCursor: null } },
              },
            ],
            continuation,
          );
          assert.equal(valid.status, 0, valid.stdout);
          writeFileSync(
            join(changed.directory, 'credentials.json'),
            JSON.stringify({
              ...JSON.parse(readFileSync(join(f.directory, 'credentials.json'), 'utf8')),
              [field]: `replacement-${field}`,
            }),
            { mode: 0o600 },
          );
          const reselected = await selectAccount(changed, 741, [command]);
          assert.equal(reselected.status, 0, reselected.stdout);
          const next = await runAccountCli(changed, [], continuation);
          assert.equal(next.status, 1, next.stdout);
          assert.equal(JSON.parse(next.stdout).error.code, 'INPUT_INVALID');
          assert.deepEqual(next.requests, []);
        } finally {
          f.close();
          changed.close();
        }
      });
    }
  }
});

test('account identifiers in provider error metadata are redacted while financial values remain', async () => {
  const f = fixture();
  try {
    await selection(f);
    const result = await runCli(
      f,
      [accounts, { ...buying, status: 403, body: { error: { code: 'denied', requestId: '741' } } }],
      ['buying-power', 'USD'],
    );
    assert.deepEqual(JSON.parse(result.stdout).error, {
      code: 'PERMISSION_DENIED',
      providerCode: 'denied',
    });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, 'PERMISSION_DENIED\n');
    assert.doesNotMatch(result.stdout + result.stderr, /741/);
    for (const [metadata, expected] of [
      [{ code: 'account-741', requestId: 'SAFE_REQUEST' }, { requestId: 'SAFE_REQUEST' }],
      [
        { code: 'denied', requestId: 'SAFE_REQUEST' },
        { providerCode: 'denied', requestId: 'SAFE_REQUEST' },
      ],
      [{ code: 'account-852', requestId: 'REQ-741' }, {}],
      [{ requestId: 'SAFE_REQUEST' }, { requestId: 'SAFE_REQUEST' }],
      [{ code: 'denied' }, { providerCode: 'denied' }],
      [{ requestId: 'REQ-741' }, {}],
      [{ code: 'account-852' }, {}],
      [{}, {}],
    ]) {
      const failed = await runCli(
        f,
        [
          accounts,
          {
            ...buying,
            status: 403,
            body: { error: { ...metadata, message: 'private-response-body' } },
          },
        ],
        ['buying-power', 'USD'],
      );
      assert.equal(failed.status, 1, failed.stdout + failed.stderr);
      assert.equal(failed.stderr, 'PERMISSION_DENIED\n');
      assert.deepEqual(JSON.parse(failed.stdout).error, { code: 'PERMISSION_DENIED', ...expected });
      assert.deepEqual(JSON.parse(failed.stdout).data, []);
      assert.equal(failed.requests.at(-1).account, '741');
      assert.equal(failed.requests.at(-1).path, '/api/v1/buying-power');
      assert.doesNotMatch(
        failed.stdout + failed.stderr,
        /741|852|99887766554|11223344556|synthetic-(client|secret|token)|private-response-body/,
      );
    }
    for (const secret of [
      'synthetic-client',
      'synthetic-secret',
      'synthetic-token',
      'account-99887766554',
      'account-11223344556',
    ]) {
      for (const metadata of [
        { code: secret, requestId: 'SAFE_REQUEST' },
        { code: 'denied', requestId: secret },
      ]) {
        const failed = await runCli(
          f,
          [
            accounts,
            {
              ...buying,
              status: 403,
              body: { error: { ...metadata, message: 'private-response-body' } },
            },
          ],
          ['buying-power', 'USD'],
        );
        assert.equal(failed.status, 1, failed.stdout + failed.stderr);
        assert.equal(failed.stderr, 'SENSITIVE_OUTPUT\n');
        assert.deepEqual(JSON.parse(failed.stdout).error, { code: 'SENSITIVE_OUTPUT' });
        assert.deepEqual(JSON.parse(failed.stdout).data, []);
        assert.doesNotMatch(
          failed.stdout + failed.stderr,
          /741|852|99887766554|11223344556|synthetic-(client|secret|token)|private-response-body/,
        );
      }
    }
    const financial = await runCli(
      f,
      [accounts, { ...buying, body: { result: { currency: 'USD', cashBuyingPower: '741' } } }],
      ['buying-power', 'USD'],
    );
    assert.equal(financial.status, 0);
    assert.equal(JSON.parse(financial.stdout).data[0].cashBuyingPower, '741');
  } finally {
    f.close();
  }
});

test('duplicate and malformed selected account responses stop before financial HTTP', async () => {
  const f = fixture();
  try {
    await selection(f);
    for (const rows of [
      [accounts.body.result[0], accounts.body.result[0]],
      [{ accountSeq: 741, accountType: 'BROKERAGE' }],
    ]) {
      const result = await runCli(f, [{ ...accounts, body: { result: rows } }], ['holdings']);
      assert.equal(JSON.parse(result.stdout).error.code, 'RESPONSE_INVALID');
      assert.equal(result.requests.at(-1).path, '/api/v1/accounts');
    }
  } finally {
    f.close();
  }
});

test('KRW buying power rejects fractional won and selection cannot expose cached tokens', async () => {
  const f = fixture();
  try {
    await selection(f);
    const result = await runCli(
      f,
      [accounts, { ...buying, body: { result: { currency: 'KRW', cashBuyingPower: '0.5' } } }],
      ['buying-power', 'KRW'],
    );
    assert.equal(result.status, 1, result.stdout);
    assert.equal(JSON.parse(result.stdout).error.code, 'RESPONSE_INVALID');
    const preserved = readFileSync(join(f.directory, 'account.json'));
    writeFileSync(f.trace, '');
    const alias = await selection(f, 741, ['holdings'], 'synthetic-token');
    assert.equal(alias.status, 1);
    assert.equal(alias.stderr, 'SENSITIVE_OUTPUT\n');
    assert.equal(JSON.parse(alias.stdout).error.code, 'SENSITIVE_OUTPUT');
    assert.equal(alias.requests.length, 0);
    assert.doesNotMatch(alias.stdout + alias.stderr, /synthetic-token/);
    assert.deepEqual(readFileSync(join(f.directory, 'account.json')), preserved);
    const again = await runCli(f, [accounts, holdings(overview)], ['holdings']);
    assert.equal(JSON.parse(again.stdout).source.accountAlias, 'primary');
  } finally {
    f.close();
  }
});

function replacementSelectionInput(f) {
  const input = join(f.directory, 'replacement.json');
  writeFileSync(
    input,
    JSON.stringify({ accountSeq: 852, alias: 'secondary', scopes: ['holdings'] }),
    { mode: 0o600 },
  );
  return input;
}

test('malformed shared state fails consistently without HTTP or replacing the account', async (t) => {
  const f = fixture();
  try {
    const original = await selection(f);
    assert.equal(original.status, 0, original.stdout + original.stderr);
    const account = join(f.directory, 'account.json');
    const preserved = readFileSync(account);
    const input = replacementSelectionInput(f);
    writeFileSync(join(f.directory, 'state.json'), '{', { mode: 0o600 });

    for (const args of [['account-select', input], ['readiness'], ['prices', 'AAPL']]) {
      await t.test(args[0], async () => {
        const result = await runCli(f, [], args);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.equal(result.requests.length, 0);
        assert.deepEqual(readFileSync(account), preserved);
        assert.equal(JSON.parse(result.stdout).error.code, 'AUTH_STORAGE');
        assert.equal(result.stderr, 'AUTH_STORAGE\n');
      });
    }
  } finally {
    f.close();
  }
});

test('invalid selection input files are rejected before HTTP and preserve the default account', async () => {
  for (const boundary of ['permissions', 'symlink', 'syntax']) {
    const f = fixture();
    try {
      const selected = await selection(f);
      assert.equal(selected.status, 0, selected.stdout + selected.stderr);
      const preserved = readFileSync(join(f.directory, 'account.json'));
      const input = replacementSelectionInput(f);
      let unsafe = input;
      if (boundary === 'permissions') chmodSync(input, 0o644);
      else if (boundary === 'syntax') writeFileSync(input, '{');
      else {
        unsafe = join(f.directory, 'selection-link.json');
        symlinkSync(input, unsafe);
      }
      const rejected = await runCli(f, [], ['account-select', unsafe]);
      assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
      assert.equal(rejected.stderr, 'ACCOUNT_SELECTION_REQUIRED\n');
      assert.equal(JSON.parse(rejected.stdout).error.code, 'ACCOUNT_SELECTION_REQUIRED');
      assert.equal(rejected.requests.length, 0);
      assert.doesNotMatch(
        rejected.stdout + rejected.stderr,
        /741|852|synthetic-secret|synthetic-token/,
      );
      assert.deepEqual(readFileSync(join(f.directory, 'account.json')), preserved);
      const retained = await runCli(f, [accounts, buying], ['buying-power', 'USD']);
      assert.equal(retained.status, 0, retained.stdout + retained.stderr);
      assert.equal(retained.stderr, '');
      assert.equal(retained.requests.at(-1).account, '741');
      assert.equal(JSON.parse(retained.stdout).source.accountAlias, 'primary');
    } finally {
      f.close();
    }
  }
});

test('official int64 account identifiers keep exact digits in selection and HTTP', async () => {
  const f = fixture();
  try {
    const selected = await selection(f, '9007199254740993');
    assert.equal(selected.status, 0, selected.stdout);
    const input = join(f.directory, 'selection-input.json');
    writeFileSync(
      input,
      '{"alias":"primary","accountSeq":9007199254740993,"scopes":["buying-power"]}',
    );
    const rawSelection = await runCli(f, [], ['account-select', input]);
    assert.equal(rawSelection.status, 0, rawSelection.stdout);
    const result = await runCli(
      f,
      [
        {
          path: '/api/v1/accounts',
          rawBody:
            '{"result":[{"accountSeq":9007199254740993,"accountNo":"99887766554","accountType":"BROKERAGE"}]}',
        },
        buying,
      ],
      ['buying-power', 'USD'],
    );
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.requests.at(-1).account, '9007199254740993');
    assert.doesNotMatch(result.stdout, /900719925474099[23]/);
  } finally {
    f.close();
  }
});

test('account selection and provider integer identifiers are validated from exact JSON tokens', async () => {
  const f = fixture();
  try {
    const input = join(f.directory, 'selection-input.json');
    writeFileSync(
      input,
      '{"alias":"primary","accountSeq":741.0000000000000000001,"scopes":["holdings"]}',
      { mode: 0o600 },
    );
    const invalid = await runCli(f, [], ['account-select', input]);
    assert.equal(invalid.status, 1, invalid.stdout);
    assert.equal(JSON.parse(invalid.stdout).error.code, 'ACCOUNT_SELECTION_REQUIRED');
    await selection(f);
    for (const id of ['"741"', '741.0000000000000000001']) {
      const result = await runCli(
        f,
        [
          {
            path: '/api/v1/accounts',
            rawBody: `{"result":[{"accountSeq":${id},"accountNo":"99887766554","accountType":"BROKERAGE"}]}`,
          },
        ],
        ['holdings'],
      );
      assert.equal(JSON.parse(result.stdout).error.code, 'RESPONSE_INVALID');
      assert.equal(result.requests.at(-1).path, '/api/v1/accounts');
    }
  } finally {
    f.close();
  }
});

test('invalid or missing holdings arrays preserve independent summaries without claiming empty holdings', async () => {
  const f = fixture();
  try {
    await selection(f);
    for (const items of [null, undefined]) {
      const value = { ...overview, items };
      const result = await runCli(f, [accounts, holdings(value)], ['holdings']);
      assert.equal(result.status, 2, result.stdout);
      const output = JSON.parse(result.stdout);
      assert.equal(output.data[0].totalPurchaseAmount.usd, '22.5000');
      assert.equal('items' in output.data[0], false);
      assert.deepEqual(output.omissions, [{ field: 'items', reason: 'invalid_items' }]);
    }
  } finally {
    f.close();
  }
});

test('holdings exclude negative prices while preserving signed zero and losses', async () => {
  const f = fixture();
  try {
    await selection(f);
    const zero = { ...holding, lastPrice: '-0.0000', averagePurchasePrice: '-00.00' };
    const invalid = [
      { ...holding, lastPrice: '-0.00001' },
      { ...holding, averagePurchasePrice: '-1.00' },
    ];
    for (const valid of [[zero], []]) {
      const result = await runCli(
        f,
        [accounts, holdings({ ...overview, items: [...invalid, ...valid] })],
        ['holdings'],
      );
      assert.equal(result.status, 2, result.stdout);
      const output = JSON.parse(result.stdout);
      assert.equal(output.status, 'partial');
      assert.deepEqual(output.data, [{ ...overview, items: valid }]);
      assert.deepEqual(output.omissions, [
        { index: 0, reason: 'invalid_item' },
        { index: 1, reason: 'invalid_item' },
      ]);
    }
  } finally {
    f.close();
  }
});
