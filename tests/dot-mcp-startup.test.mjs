import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { waitForListenerClose } from './dot-mcp-helper.mjs';

const open = '2026-11-24T12:00:00.000Z';
const closed = '2026-11-24T12:20:00.000Z';

function stateDirectory(t) {
  const state = mkdtempSync(join(tmpdir(), 'dot-startup-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  return state;
}

function args(state, time, tunnel, launcher = '/unused', port = '0') {
  return [
    '--import',
    `data:text/javascript,Date.now=()=>${Date.parse(time)}`,
    'scripts/run-dot-mcp.ts',
    launcher,
    tunnel,
    state,
    port,
  ];
}

function run(state, time, tunnel = join(state, 'missing-tunnel'), launcher, preload) {
  const imports = preload
    ? ['--import', `data:text/javascript,${encodeURIComponent(preload)}`]
    : [];
  const [flag, clock, ...argv] = args(state, time, tunnel, launcher);
  const result = spawnSync(process.execPath, [flag, clock, ...imports, ...argv], {
    encoding: 'utf8',
    timeout: 10000,
    killSignal: 'SIGKILL',
  });
  if (result.error) throw result.error;
  assert.equal(result.stderr, '');
  return {
    entries: result.stdout.trim()
      ? result.stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [],
    signal: result.signal,
    status: result.status,
  };
}

function invoke(state, time, status, code, exitCode) {
  const result = run(state, time);
  assert.deepEqual(result.entries, [{ session: '2026-11-24', time, status, code }]);
  assert.equal(result.status, exitCode);
}

for (const [label, launcher, port] of [
  ['relative path', 'private-launcher', '0'],
  ['out-of-range port', '/unused', '65536'],
]) {
  test(`direct startup rejects invalid arguments without echoing them (${label})`, (t) => {
    const argv = args(stateDirectory(t), closed, '/unused', launcher, port);
    const result = spawnSync(process.execPath, argv, { encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    const [line, ...rest] = result.stderr.split('\n');
    assert.deepEqual(rest, ['']);
    const entry = JSON.parse(line);
    assert.equal(new Date(entry.time).toISOString(), entry.time);
    assert.deepEqual(entry, { time: entry.time, status: 'error', code: 'INVALID_START_ARGUMENTS' });
  });
}

for (const [exitCode, tunnel] of [
  [0, '/usr/bin/true'],
  [1, '/usr/bin/false'],
]) {
  test(`direct launcher fails when the tunnel exits with ${exitCode} and retains the claim`, (t) => {
    const state = stateDirectory(t);
    const result = run(state, open, tunnel);
    assert.equal(result.entries.at(-1).code, 'TUNNEL_EXIT');
    assert.equal(result.status, 1);
    invoke(state, open, 'skipped', 'SESSION_CLAIMED', 0);
  });
}

test('direct launcher succeeds when asked to stop with a running tunnel', async (t) => {
  const state = stateDirectory(t);
  const tunnel = join(state, 'tunnel');
  const marker = join(state, 'url');
  writeFileSync(
    tunnel,
    `#!/bin/sh
printf '%s' "$1" > "${marker}.tmp" && mv "${marker}.tmp" "${marker}"
exec cat
`,
    { mode: 0o700 },
  );
  const run = promisify(execFile)(process.execPath, args(state, open, tunnel), {
    timeout: 10000,
    killSignal: 'SIGKILL',
  });
  const completed = Promise.allSettled([run]);
  try {
    const signal = AbortSignal.timeout(5000);
    while (!existsSync(marker)) await delay(10, undefined, { signal });
    const response = await fetch(readFileSync(marker, 'utf8'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      signal,
    });
    assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: 1, result: {} });
    run.child.kill('SIGTERM');
    const { stdout, stderr } = await run;
    assert.equal(stderr, '');
    const statuses = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).status);
    assert.deepEqual(statuses, ['started', 'closed']);
  } finally {
    run.child.kill('SIGKILL');
    await completed;
  }
});

test('a stop observed before claiming the session leaves it available', (t) => {
  const state = stateDirectory(t);
  const preload = `const on = process.on;
process.on = function (event, handler) {
  const result = on.call(this, event, handler);
  if (event === 'SIGINT') process.emit('SIGINT');
  return result;
};`;
  const result = run(state, open, '/usr/bin/true', undefined, preload);
  assert.equal(result.status, 0, result.signal);
  assert.deepEqual(
    result.entries.map(({ status }) => status),
    ['closed'],
  );
  assert.ok(!existsSync(join(state, '2026-11-24')));
  invoke(state, open, 'error', 'TUNNEL_START_FAILED', 1);
});

function writeStartupTunnel(tunnel, ready, stopped, finish) {
  writeFileSync(
    tunnel,
    `#!${process.execPath}
import { existsSync, writeFileSync } from 'node:fs';
process.once('SIGTERM', () => {
  writeFileSync(${JSON.stringify(stopped)}, '');
  if (!${Boolean(finish)}) process.exit(0);
  setInterval(() => {
    if (existsSync(${JSON.stringify(finish)})) process.exit(0);
  }, 10);
});
writeFileSync(${JSON.stringify(ready)}, process.argv[2]);
setTimeout(() => process.exit(1), 5000);
`,
    { mode: 0o700 },
  );
}

for (const observed of ['2026-11-24T12:19:59.999Z', closed]) {
  test(`direct startup observes tunnel readiness at ${observed}`, async (t) => {
    const state = stateDirectory(t);
    const tunnel = join(state, 'tunnel');
    const ready = join(state, 'ready');
    const stopped = join(state, 'stopped');
    writeStartupTunnel(tunnel, ready, stopped);
    const preload = `
import events from 'node:events';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
const original = events.once;
let clock = Date.now;
Date.now = () => clock();
events.once = async (emitter, name, ...rest) => {
  const result = await original(emitter, name, ...rest);
  if (name === 'spawn') {
    const deadline = AbortSignal.timeout(3000);
    while (!existsSync(${JSON.stringify(ready)})) await delay(10, undefined, { signal: deadline });
    let at = ${Date.parse(observed)};
    clock = () => at++;
  }
  return result;
};
syncBuiltinESMExports();
`;
    const result = run(state, open, tunnel, undefined, preload);
    assert.equal(result.status, 0);
    assert.ok(existsSync(stopped));
    await waitForListenerClose(readFileSync(ready, 'utf8'), AbortSignal.timeout(3000));
    if (observed === closed) {
      assert.deepEqual(
        result.entries.map(({ status, code }) => [status, code]),
        [['skipped', 'WINDOW_CLOSED']],
      );
    } else {
      assert.deepEqual(result.entries[0], {
        session: '2026-11-24',
        time: observed,
        status: 'started',
      });
      assert.deepEqual(
        result.entries.slice(1).map(({ status, code }) => [status, code]),
        [['closed', 'WINDOW_CLOSED']],
      );
    }
    invoke(state, open, 'skipped', 'SESSION_CLAIMED', 0);
  });
}

for (const [event, release] of [
  ['listening', false],
  ['spawn', false],
  ['spawn', true],
]) {
  test(`direct startup stops while ${event} completion is held${release ? ' and then released' : ''}`, (t) => {
    const state = stateDirectory(t);
    const tunnel = join(state, 'tunnel');
    const ready = join(state, 'ready');
    const stopped = join(state, 'stopped');
    const finish = join(state, 'finish');
    writeStartupTunnel(tunnel, ready, stopped, release ? finish : undefined);
    const preload = `
import events from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForListenerClose } from ${JSON.stringify(new URL('./dot-mcp-helper.mjs', import.meta.url).href)};
const original = events.once;
let clock = Date.now;
Date.now = () => clock();
events.once = async (emitter, name, ...rest) => {
  const result = await original(emitter, name, ...rest);
  if (name !== ${JSON.stringify(event)}) return result;
  const deadline = AbortSignal.timeout(3000);
  if (name === 'spawn') {
    while (!existsSync(${JSON.stringify(ready)})) await delay(10, undefined, { signal: deadline });
  }
  process.kill(process.pid, name === 'spawn' ? 'SIGTERM' : 'SIGINT');
  if (${release}) {
    while (!existsSync(${JSON.stringify(stopped)})) await delay(10, undefined, { signal: deadline });
    const url = readFileSync(${JSON.stringify(ready)}, 'utf8');
    await waitForListenerClose(url, deadline);
    clock = () => ${Date.parse(closed)};
    setImmediate(() => writeFileSync(${JSON.stringify(finish)}, ''));
    return result;
  }
  return new Promise(() => {});
};
syncBuiltinESMExports();
`;
    const result = run(state, open, tunnel, undefined, preload);
    assert.equal(result.status, 0, result.signal);
    assert.deepEqual(
      result.entries.map(({ status }) => status),
      ['closed'],
    );
    assert.equal(existsSync(ready), event === 'spawn');
    assert.equal(existsSync(stopped), event === 'spawn');
    assert.equal(existsSync(finish), release);
    invoke(state, open, 'skipped', 'SESSION_CLAIMED', 0);
  });
}

test('listener observation keeps probing after a broken connection', async (t) => {
  let accepted = 0;
  const server = createServer((socket) => {
    accepted++;
    socket.destroy();
    server.close();
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  let attempts = 0;
  await waitForListenerClose(url, AbortSignal.timeout(5000), (options) => {
    if (attempts++ > 0) return createConnection(options);
    const broken = new Socket();
    queueMicrotask(() =>
      broken.destroy(Object.assign(new Error('synthetic break'), { code: 'EPIPE' })),
    );
    return broken;
  });
  assert.equal(accepted, 1, 'an observation connection error does not prove the listener closed');
});

for (const signalName of ['SIGTERM', 'SIGINT']) {
  test(`direct launcher drains a running query across repeated ${signalName}`, async (t) => {
    const state = stateDirectory(t);
    const marker = (name) => join(state, name);
    function executable(name, body) {
      const path = marker(`${name}.mjs`);
      writeFileSync(
        path,
        `#!${process.execPath}
        import { existsSync, renameSync, writeFileSync } from 'node:fs';
        import { setTimeout as delay } from 'node:timers/promises';
        const marker = name => ${JSON.stringify(state)} + '/' + name;
        setTimeout(() => process.exit(1), 5000).unref();
        ${body}`,
        { mode: 0o700 },
      );
      return path;
    }
    const tunnel = executable(
      'tunnel',
      `
      process.on('SIGTERM', () => {
        writeFileSync(marker('tunnel-stopped'), '');
        process.exit(0);
      });
      writeFileSync(marker('url.tmp'), process.argv[2]);
      renameSync(marker('url.tmp'), marker('url'));
      setInterval(() => {}, 5000);
    `,
    );
    const price = {
      symbol: 'DEMO',
      lastPrice: '12.3400',
      currency: 'USD',
      priceAge: {
        seconds: null,
        thresholdSeconds: 900,
        exceedsThreshold: null,
        unavailableReason: 'timestamp_missing',
      },
    };
    const launcher = executable(
      'launcher',
      `
      const ready = process.argv[2] === 'readiness';
      if (!ready) {
        writeFileSync(marker('query-started'), '');
        while (!existsSync(marker('release'))) await delay(10);
        process.on('exit', () => writeFileSync(marker('query-exited'), ''));
      }
      console.log(JSON.stringify({
        version: 1, status: 'success', retrievedAt: ${JSON.stringify(open)}, omissions: [],
        source: { provider: 'tossinvest', endpoint: ready ? 'local:readiness' : '/api/v1/prices' },
        data: ready ? [{ readiness: 'ready', token: 'valid', reasons: [] }] : [${JSON.stringify(price)}],
      }));
    `,
    );
    const run = promisify(execFile)(process.execPath, args(state, open, tunnel, launcher), {
      timeout: 10000,
      killSignal: 'SIGKILL',
    });
    const completed = Promise.allSettled([run]);
    const signal = AbortSignal.timeout(5000);
    try {
      while (!existsSync(marker('url'))) await delay(10, undefined, { signal });
      const url = readFileSync(marker('url'), 'utf8');
      const request = fetch(url, {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'prices', arguments: { symbols: ['DEMO'] } },
        }),
      }).then((response) => response.json());
      void request.catch(() => {});
      while (!existsSync(marker('query-started'))) await delay(10, undefined, { signal });
      assert.ok(run.child.kill(signalName));
      await waitForListenerClose(url, signal);
      assert.ok(run.child.kill(signalName));
      writeFileSync(marker('release'), '');
      const { stdout, stderr } = await run;
      assert.equal(stderr, '');
      const response = await request.catch((cause) => {
        throw new Error('running MCP request did not return a complete response', { cause });
      });
      assert.deepEqual(response.result.structuredContent.response.data, [price]);
      assert.ok(existsSync(marker('query-exited')));
      assert.ok(existsSync(marker('tunnel-stopped')));
      const statuses = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).status);
      assert.deepEqual(statuses, ['started', 'success', 'closed']);
    } finally {
      writeFileSync(marker('release'), '');
      run.child.kill('SIGKILL');
      await completed;
    }
  });
}

test('direct launcher fails when the tunnel exits while a response is draining', (t) => {
  const state = stateDirectory(t);
  const tunnel = join(state, 'tunnel.mjs');
  const launcher = join(state, 'launcher.mjs');
  const pid = JSON.stringify(join(state, 'tunnel.pid'));
  const listenerClosed = join(state, 'listener-closed');
  const disconnected = join(state, 'disconnected');
  const helper = new URL('./dot-mcp-helper.mjs', import.meta.url).href;
  writeFileSync(
    tunnel,
    `#!${process.execPath}
    import { writeFileSync } from 'node:fs';
    import { waitForListenerClose } from ${JSON.stringify(helper)};
    const url = process.argv[2];
    const controller = new AbortController();
    const disconnect = new Error('intentional tunnel disconnect');
    writeFileSync(${pid}, String(process.pid));
    const request = fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'prices', arguments: { symbols: ['DEMO'] } } }),
    }).then((response) => response.text()).catch((error) => error);
    await waitForListenerClose(url, AbortSignal.timeout(5000));
    writeFileSync(${JSON.stringify(listenerClosed)}, '');
    controller.abort(disconnect);
    const outcome = await request;
    if (outcome !== disconnect) throw new Error('MCP request did not end with the intended disconnect', { cause: outcome });
    writeFileSync(${JSON.stringify(disconnected)}, '');
  `,
    { mode: 0o700 },
  );
  writeFileSync(
    launcher,
    `#!${process.execPath}
    import { readFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    if (process.argv[2] === 'readiness') {
      console.log(JSON.stringify({
        version: 1, status: 'success', retrievedAt: ${JSON.stringify(open)}, omissions: [],
        source: { provider: 'tossinvest', endpoint: 'local:readiness' },
        data: [{ readiness: 'ready', token: 'valid', reasons: [] }],
      }));
      process.exit();
    }
    const tunnel = Number(readFileSync(${pid}, 'utf8'));
    process.kill(process.ppid, 'SIGTERM');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try { process.kill(tunnel, 0); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        break;
      }
      await delay(10);
    }
  `,
    { mode: 0o700 },
  );
  const result = run(state, open, tunnel, launcher);
  assert.ok(existsSync(listenerClosed), 'tunnel listener observation did not reach TCP refusal');
  assert.ok(existsSync(disconnected), 'tunnel POST did not end with the intended disconnect');
  assert.ok(result.entries.some(({ code }) => code === 'TUNNEL_EXIT'));
  assert.equal(result.status, 1);
});

test('direct startup fails when the state directory is shared', (t) => {
  const state = stateDirectory(t);
  chmodSync(state, 0o770);
  invoke(state, open, 'error', 'SESSION_STORAGE_UNSAFE', 1);
});

test('direct startup retains the claim after tunnel failure and skips the next attempt', (t) => {
  const state = stateDirectory(t);
  invoke(state, open, 'error', 'TUNNEL_START_FAILED', 1);
  invoke(state, open, 'skipped', 'SESSION_CLAIMED', 0);
});

test('direct startup skips a closed window without claiming the session', (t) => {
  const state = stateDirectory(t);
  invoke(state, closed, 'skipped', 'WINDOW_CLOSED', 0);
  invoke(state, open, 'error', 'TUNNEL_START_FAILED', 1);
});

test('direct startup identifies a state path occupied by a file as unsafe', (t) => {
  const state = join(stateDirectory(t), 'state');
  writeFileSync(state, '');
  invoke(state, open, 'error', 'SESSION_STORAGE_UNSAFE', 1);
});

test('direct startup reports only diagnostic metadata on stderr for a storage exception', (t) => {
  const file = join(stateDirectory(t), 'parent');
  writeFileSync(file, '');
  const result = spawnSync(process.execPath, args(join(file, 'state'), open, '/unused'), {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  const entry = JSON.parse(result.stderr);
  assert.equal(new Date(entry.time).toISOString(), entry.time);
  assert.deepEqual(entry, { time: entry.time, status: 'error', code: 'START_FAILED' });
});
