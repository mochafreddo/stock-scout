import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs, { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import { setInterval as realInterval } from 'node:timers';
import { setTimeout as realSleep } from 'node:timers/promises';

if (process.env.TEST_CLI_TRACE)
  appendFileSync(process.env.TEST_CLI_TRACE, `${JSON.stringify(process.argv.slice(2))}\n`, {
    mode: 0o600,
  });

if (process.env.TEST_CLI_UMASK) process.umask(Number(process.env.TEST_CLI_UMASK));
if (process.env.TEST_STATE_READ_FAILURE) {
  const [method, code] = process.env.TEST_STATE_READ_FAILURE.split(':');
  const original = fs[method];
  mock.method(fs, method, (path, ...args) => {
    if (path === `${process.env.TOSS_STATE_DIR}/state.json`)
      throw Object.assign(new Error('synthetic state read failure'), { code });
    return original(path, ...args);
  });
}
if (process.env.TEST_TEMP_FILE_UMASK) {
  const open = fs.openSync;
  mock.method(fs, 'openSync', (path, ...args) => {
    if (typeof path !== 'string' || !path.endsWith('.tmp')) return open(path, ...args);
    const previous = process.umask(Number(process.env.TEST_TEMP_FILE_UMASK));
    try {
      return open(path, ...args);
    } finally {
      process.umask(previous);
    }
  });
}
const nativeHrtime = process.hrtime.bigint.bind(process.hrtime);
function publishJson(path, value) {
  const pending = `${path}.pending`;
  writeFileSync(pending, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(pending, path);
}
if (process.env.TEST_PLATFORM)
  Object.defineProperty(process, 'platform', { value: process.env.TEST_PLATFORM });
const boot = process.env.TEST_BOOT_ID || '11111111-1111-4111-8111-111111111111';
const execFileSync = childProcess.execFileSync;
mock.method(childProcess, 'execFileSync', (file, args, options) => {
  if (file === '/usr/sbin/sysctl' && args.join(' ') === '-n kern.bootsessionuuid') {
    if (process.env.TEST_CLOCK_UNAVAILABLE) throw new Error('synthetic-secret');
    return `${boot}\n`;
  }
  return execFileSync(file, args, options);
});
const readFileSync = fs.readFileSync;
if (process.env.TEST_SHARED_CLOCK_FILE)
  mock.method(process.hrtime, 'bigint', () => {
    if (!existsSync(process.env.TEST_SHARED_CLOCK_FILE)) return nativeHrtime();
    const clock = JSON.parse(readFileSync(process.env.TEST_SHARED_CLOCK_FILE));
    return BigInt(clock.nowNs) + (clock.startedNs ? nativeHrtime() - BigInt(clock.startedNs) : 0n);
  });
let observedDeadline;
let stateDescriptor;
if (process.env.TEST_WAIT_GATE) {
  const openSync = fs.openSync;
  const closeSync = fs.closeSync;
  const readSync = fs.readSync;
  let stateBytes = [];
  mock.method(fs, 'openSync', (file, ...args) => {
    const descriptor = openSync(file, ...args);
    if (file === `${process.env.TOSS_STATE_DIR}/state.json`) {
      stateDescriptor = descriptor;
      stateBytes = [];
    }
    return descriptor;
  });
  mock.method(fs, 'readSync', (descriptor, buffer, offset, ...args) => {
    const count = readSync(descriptor, buffer, offset, ...args);
    if (descriptor === stateDescriptor && count)
      stateBytes.push(buffer.subarray(offset, offset + count));
    return count;
  });
  mock.method(fs, 'closeSync', (descriptor) => {
    if (descriptor === stateDescriptor) {
      stateDescriptor = undefined;
      observedDeadline = {
        nextNs: JSON.parse(Buffer.concat(stateBytes)).clock.nextNs,
        readNs: process.hrtime.bigint().toString(),
      };
    }
    return closeSync(descriptor);
  });
}
mock.method(fs, 'readFileSync', (file, ...args) => {
  if (file === '/proc/sys/kernel/random/boot_id') {
    if (process.env.TEST_CLOCK_UNAVAILABLE) throw new Error('synthetic-secret');
    return `${boot}\n`;
  }
  if (file === '/proc/self/timens_offsets') {
    if (process.env.TEST_TIME_OFFSET_UNAVAILABLE) throw new Error('synthetic-secret');
    return process.env.TEST_TIME_OFFSET || 'monotonic 0 0\nboottime 0 0\n';
  }
  return readFileSync(file, ...args);
});
if (process.env.TEST_WAIT_GATE) {
  const setTimeout = globalThis.setTimeout;
  let observedWait = false;
  mock.method(globalThis, 'setTimeout', (callback, milliseconds, ...args) => {
    const waitNs = process.hrtime.bigint();
    if (
      !observedWait &&
      observedDeadline &&
      milliseconds > 0 &&
      milliseconds >= Number(BigInt(observedDeadline.nextNs) - waitNs) / 1000000 &&
      milliseconds <=
        Number(BigInt(observedDeadline.nextNs) - BigInt(observedDeadline.readNs)) / 1000000
    ) {
      observedWait = true;
      const timer = setTimeout(async () => {
        while (!existsSync(process.env.TEST_WAIT_GATE)) await realSleep(5);
        callback(...args);
      }, milliseconds);
      publishJson(`${process.env.TEST_WAIT_GATE}.ready`, {
        ...observedDeadline,
        milliseconds,
      });
      return timer;
    }
    return setTimeout(callback, milliseconds, ...args);
  });
}
const readlinkSync = fs.readlinkSync;
if (process.env.TEST_RELEASE_CLIENT_LOCK) {
  const lstatSync = fs.lstatSync;
  let released = false;
  mock.method(fs, 'lstatSync', (path, ...args) => {
    if (!released && path === `${process.env.TOSS_STATE_DIR}/client.lock`) {
      fs.rmdirSync(path);
      released = true;
    }
    return lstatSync(path, ...args);
  });
}
let cooldownSaveFailed = false;
if (process.env.TEST_RECOVERY_FAILURE === 'lock-validation') {
  const lstatSync = fs.lstatSync;
  mock.method(fs, 'lstatSync', (path, ...args) => {
    if (cooldownSaveFailed && path === `${process.env.TOSS_STATE_DIR}/client.lock`)
      throw Object.assign(new Error('synthetic-secret'), { code: 'EIO' });
    return lstatSync(path, ...args);
  });
}
const mkdirSync = fs.mkdirSync;
mock.method(fs, 'mkdirSync', (path, ...args) => {
  if (cooldownSaveFailed && process.env.TEST_RECOVERY_TRACE)
    appendFileSync(process.env.TEST_RECOVERY_TRACE, 'mkdir\n');
  const result = mkdirSync(path, ...args);
  if (
    process.env.TEST_ACCOUNT_LOCK_ELAPSED &&
    path === `${process.env.TOSS_STATE_DIR}/account.lock`
  ) {
    const elapsed = performance.now() + 60001;
    mock.method(performance, 'now', () => elapsed);
  }
  return result;
});
if (process.env.TEST_FAIL_LOCK_RELEASE) {
  const rmdirSync = fs.rmdirSync;
  mock.method(fs, 'rmdirSync', (path, ...args) => {
    if (path === `${process.env.TOSS_STATE_DIR}/${process.env.TEST_FAIL_LOCK_RELEASE}`)
      throw Object.assign(new Error('synthetic-secret'), { code: 'EIO' });
    return rmdirSync(path, ...args);
  });
}
const fsyncSync = fs.fsyncSync;
let accountRenamed = false;
let directorySyncDelay = Number(process.env.TEST_FIRST_DIRECTORY_SYNC_MS || 0);
mock.method(fs, 'fsyncSync', (descriptor) => {
  if (
    process.env.TEST_FAIL_ACCOUNT_SAVE === 'directory-sync' &&
    accountRenamed &&
    fs.fstatSync(descriptor).isDirectory()
  )
    throw new Error('synthetic-secret');
  if (
    process.env.TEST_FAIL_RESERVATION_SYNC === (started ? 'after' : 'before') &&
    fs.fstatSync(descriptor).isDirectory()
  )
    throw new Error('synthetic-secret');
  const result = fsyncSync(descriptor);
  if (directorySyncDelay && fs.fstatSync(descriptor).isDirectory()) {
    mock.timers.tick(directorySyncDelay);
    directorySyncDelay = 0;
  }
  return result;
});
const renameSync = fs.renameSync;
mock.method(fs, 'renameSync', (source, target) => {
  if (
    process.env.TEST_FAIL_ACCOUNT_SAVE === 'rename' &&
    target === `${process.env.TOSS_STATE_DIR}/account.json`
  )
    throw new Error('synthetic-secret');
  if (
    process.env.TEST_FAIL_COOLDOWN_SAVE_ONCE &&
    !cooldownSaveFailed &&
    /\/cooldown-[0-9a-f-]{36}\.json$/.test(target)
  ) {
    cooldownSaveFailed = true;
    if (process.env.TEST_COOLDOWN_SAVE_DELAY_MS)
      mock.timers.tick(Number(process.env.TEST_COOLDOWN_SAVE_DELAY_MS));
    if (process.env.TEST_RECOVERY_FAILURE === 'read')
      fs.unlinkSync(`${process.env.TOSS_STATE_DIR}/state.json`);
    if (process.env.TEST_RECOVERY_FAILURE === 'busy') {
      mkdirSync(`${process.env.TOSS_STATE_DIR}/client.lock`, { mode: 0o700 });
      const schedule = globalThis.setTimeout;
      mock.method(globalThis, 'setTimeout', (...args) => {
        appendFileSync(process.env.TEST_RECOVERY_TRACE, 'timer\n');
        return schedule(...args);
      });
    }
    throw Object.assign(new Error('synthetic-secret'), { code: 'EIO' });
  }
  if (
    (process.env.TEST_FAIL_STATE_SAVE ||
      (cooldownSaveFailed && process.env.TEST_RECOVERY_FAILURE === 'write')) &&
    target === `${process.env.TOSS_STATE_DIR}/state.json`
  )
    throw new Error('synthetic-secret');
  if (
    process.env.TEST_FAIL_REJECTED_ISSUANCE_SAVE &&
    target === `${process.env.TOSS_STATE_DIR}/state.json` &&
    JSON.parse(readFileSync(source)).pending === false
  )
    throw new Error('synthetic-secret');
  const result = renameSync(source, target);
  if (target === `${process.env.TOSS_STATE_DIR}/account.json`) accountRenamed = true;
  if (
    process.env.TEST_ACCOUNT_SAVED_ELAPSED &&
    target === `${process.env.TOSS_STATE_DIR}/account.json`
  ) {
    const elapsed = performance.now() + 60001;
    mock.method(performance, 'now', () => elapsed);
  }
  if (process.env.TEST_COOLDOWN_SAVED && /\/cooldown-[0-9a-f-]{36}\.json$/.test(target))
    publishJson(process.env.TEST_COOLDOWN_SAVED, JSON.parse(readFileSync(target)));
  return result;
});
mock.method(fs, 'readlinkSync', (file, ...args) => {
  if (file === '/proc/self/ns/time') return process.env.TEST_TIME_NAMESPACE || 'time:[123]';
  if (file === '/proc/self/ns/time_for_children')
    return process.env.TEST_CHILD_TIME_NAMESPACE || process.env.TEST_TIME_NAMESPACE || 'time:[123]';
  return readlinkSync(file, ...args);
});
syncBuiltinESMExports();
let clock;
if (!process.env.TEST_REAL_CLOCK) {
  mock.timers.enable({
    apis: ['Date', 'setTimeout'],
    now: Number(process.env.TEST_CLOCK_START || Date.parse('2026-11-06T15:00:00Z')),
  });
  const sharedNow = Date.now.bind(Date);
  const sharedStart = sharedNow();
  mock.method(process.hrtime, 'bigint', () =>
    process.env.TEST_SHARED_CLOCK_START_NS
      ? BigInt(process.env.TEST_SHARED_CLOCK_START_NS) +
        BigInt(sharedNow() - sharedStart) * 1000000n
      : BigInt(sharedNow()) * 1000000n,
  );
  clock = realInterval(() => mock.timers.tick(100), 1);
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (...args) => {
    clearInterval(clock);
    return write(...args);
  };
}
if (process.env.TEST_CLOCK_WALL_FIXED)
  mock.method(Date, 'now', () => Number(process.env.TEST_CLOCK_WALL_FIXED));
if (process.env.TEST_CLOCK_JUMP) {
  let calls = 0;
  const jump = Number(process.env.TEST_CLOCK_JUMP_MS || 60001);
  const at = Number(process.env.TEST_CLOCK_JUMP_AT || 3);
  if (process.env.TEST_CLOCK_JUMP === 'wall') {
    const original = Date.now.bind(Date);
    Date.now = () => original() + (++calls >= at ? jump : 0);
  } else mock.method(performance, 'now', () => (++calls >= at ? jump : 0));
}
const authSteps = JSON.parse(process.env.TEST_AUTH_STEPS || '[]');

const steps = JSON.parse(process.env.TEST_STEPS || '[]');
let started = false;
async function scenario(url, init) {
  if (!started && process.env.TEST_START_DELAY)
    mock.timers.tick(Number(process.env.TEST_START_DELAY));
  started = true;
  const address = new URL(url);
  assert.equal(address.origin, 'https://openapi.tossinvest.com');
  appendFileSync(
    process.env.TEST_TRACE,
    `${JSON.stringify({ path: address.pathname, query: address.search, method: init.method, at: Date.now(), nativeNs: nativeHrtime().toString(), sharedNs: process.hrtime.bigint().toString(), authorization: init.headers.authorization, account: init.headers['X-Tossinvest-Account'], body: init.body })}\n`,
  );
  let step;
  if (address.pathname === '/oauth2/token') {
    assert.equal(init.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(init.body)), {
      grant_type: 'client_credentials',
      client_id: 'synthetic-client',
      client_secret: process.env.TEST_CLIENT_SECRET || 'synthetic-secret',
    });
    step = authSteps.shift();
    if (!step)
      return Response.json({
        access_token: 'synthetic-token',
        token_type: 'Bearer',
        expires_in: 86400,
      });
  } else {
    assert.equal(init.method, 'GET');
    step = steps.shift() || {
      body: {
        result: [
          {
            symbol: 'AAPL',
            lastPrice: '185.7000',
            currency: 'USD',
            timestamp: '2026-11-06T10:30:00-05:00',
          },
        ],
      },
    };
    assert.equal(address.pathname, step.path || '/api/v1/prices');
    assert.equal(init.headers.authorization, `Bearer ${step.expectedToken || 'synthetic-token'}`);
  }
  if (step.gate) {
    const gateStartedNs = nativeHrtime();
    if (process.env.TEST_SHARED_CLOCK_FILE)
      publishJson(process.env.TEST_SHARED_CLOCK_FILE, { nowNs: gateStartedNs.toString() });
    writeFileSync(`${process.env.TEST_GATE}.ready`, 'ready', { mode: 0o600 });
    if (process.env.TEST_GATE_ELAPSED) {
      let deadline;
      while (!deadline) {
        const state = JSON.parse(readFileSync(`${process.env.TOSS_STATE_DIR}/state.json`));
        if (BigInt(state.clock.nextNs) > gateStartedNs) deadline = BigInt(state.clock.nextNs);
        else await realSleep(5);
      }
      do {
        await realSleep(5);
        deadline = BigInt(
          JSON.parse(readFileSync(`${process.env.TOSS_STATE_DIR}/state.json`)).clock.nextNs,
        );
      } while (nativeHrtime() <= deadline);
      await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
      publishJson(process.env.TEST_GATE_ELAPSED, {
        deadlineNs: deadline.toString(),
        observedNs: nativeHrtime().toString(),
      });
    }
    while (!existsSync(process.env.TEST_GATE)) await realSleep(5);
    writeFileSync(`${process.env.TEST_GATE}.released`, nativeHrtime().toString(), { mode: 0o600 });
  }
  if (step.oversizedCancel)
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(1048577));
        },
        cancel() {
          throw new Error('synthetic-secret');
        },
      }),
      { status: step.status || 200, headers: step.headers },
    );
  if (step.bodyHang)
    return new Response(
      new ReadableStream({
        start() {
          if (step.interrupt) process.kill(process.pid, 'SIGTERM');
        },
      }),
      { status: step.status || 200, headers: step.headers },
    );
  if (step.bodyFailure)
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":{"code":"expired-token"}}'));
        },
        pull(controller) {
          controller.error(new TypeError('synthetic-secret'));
        },
      }),
      { status: step.status || 200, headers: step.headers },
    );
  if (step.interrupt) {
    process.kill(process.pid, 'SIGTERM');
    return new Promise(() => {});
  }
  if (step.advance) mock.timers.tick(step.advance);
  if (step.monotonicAdvance) {
    const advanced = performance.now() + step.monotonicAdvance;
    mock.method(performance, 'now', () => advanced);
  }
  if (step.transport) throw new TypeError('synthetic-secret');
  if (step.hang) return new Promise(() => {});
  if (step.responseChunks)
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of step.responseChunks)
            controller.enqueue(
              Array.isArray(chunk)
                ? Uint8Array.from(chunk)
                : new TextEncoder().encode(typeof chunk === 'number' ? ' '.repeat(chunk) : chunk),
            );
          controller.close();
        },
      }),
      { status: step.status || 200, headers: step.headers },
    );
  if (step.rawBody)
    return new Response(step.rawBody, { status: step.status || 200, headers: step.headers });
  if (step.freezeAt) {
    clearInterval(clock);
    mock.timers.setTime(Date.parse(step.freezeAt));
  }
  const response = Response.json(step.body, { status: step.status || 200, headers: step.headers });
  if (step.responseWallJump) {
    const original = Date.now.bind(Date);
    Date.now = () => original() + step.responseWallJump;
  }
  if (step.wallJump) {
    const getReader = response.body.getReader.bind(response.body);
    mock.method(response.body, 'getReader', () => {
      const reader = getReader();
      const read = reader.read.bind(reader);
      let changed = false;
      mock.method(reader, 'read', async () => {
        const result = await read();
        if (!changed) {
          changed = true;
          const original = Date.now.bind(Date);
          Date.now = () => original() + step.wallJump;
        }
        return result;
      });
      return reader;
    });
  }
  return response;
}

const loopbackRequests = [];
if (process.env.TEST_TRACE_LOOPBACK)
  process.once('exit', () => {
    appendFileSync(
      process.env.TEST_TRACE,
      loopbackRequests.map((request) => `${JSON.stringify(request)}\n`).join(''),
      { mode: 0o600 },
    );
  });

mock.method(https, 'request', (url, options, receive) => {
  assert.equal(url.origin, 'https://openapi.tossinvest.com');
  if (process.env.TEST_LOOPBACK_PORT) {
    const req = http.request(
      new URL(url.pathname + url.search, `http://127.0.0.1:${process.env.TEST_LOOPBACK_PORT}`),
      options,
      receive,
    );
    if (process.env.TEST_TRACE_LOOPBACK) {
      const trace = { method: req.method, pid: process.pid };
      const end = req.end.bind(req);
      req.end = (...args) => {
        const sentNs = nativeHrtime();
        const result = end(...args);
        trace.nativeNs = sentNs.toString();
        loopbackRequests.push(trace);
        return result;
      };
      req.prependOnceListener('response', (response) => {
        trace.responseNs = nativeHrtime().toString();
        trace.status = response.statusCode;
      });
    }
    return req;
  }
  const req = new EventEmitter();
  req.end = (body) => {
    const onResponse = (response) => {
      receive({
        statusCode: response.status,
        headers: Object.fromEntries(response.headers),
        rawHeaders: [...response.headers].flat(),
        async *[Symbol.asyncIterator]() {
          const reader = response.body.getReader();
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) return;
              yield part.value;
            }
          } finally {
            void reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        },
      });
    };
    scenario(url, { ...options, body }).then(onResponse, (err) => req.emit('error', err));
  };
  return req;
});
syncBuiltinESMExports();

const nativeFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (!process.env.TEST_LOOPBACK_PORT) return scenario(url, init);
  const address = new URL(url);
  assert.equal(address.origin, 'https://openapi.tossinvest.com');
  return nativeFetch(
    new URL(
      address.pathname + address.search,
      `http://127.0.0.1:${process.env.TEST_LOOPBACK_PORT}`,
    ),
    init,
  );
};
