import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createDotServer } from './dot-mcp.ts';
import { DotWindow } from './dot-mcp-window.ts';

type Options = {
  launcher: string;
  port: number;
  state: string;
  tunnel: string;
  signal?: AbortSignal;
  now?: () => number;
  log?: (entry: Record<string, string>) => void;
};

export async function runScheduledDot(options: Options) {
  const { now = Date.now, log = (entry) => console.log(JSON.stringify(entry)), signal } = options;
  const time = now();
  const session = new Date(time + 9 * 3600000).toISOString().slice(0, 10);
  const start = Date.parse(`${session}T20:55:00+09:00`);
  const end = Date.parse(`${session}T21:20:00+09:00`);
  const report = (status: string, code?: string, at = now()) =>
    log({ session, time: new Date(at).toISOString(), status, ...(code && { code }) });
  const isOpen = (at = now()) => at >= start && at < end;
  if (signal?.aborted) {
    report('closed');
    return;
  }
  if (!isOpen()) {
    report('skipped', 'WINDOW_CLOSED');
    return;
  }
  try {
    mkdirSync(options.state, { recursive: true, mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const state = lstatSync(options.state);
  if (!state.isDirectory() || state.uid !== process.getuid?.() || (state.mode & 0o077) !== 0) {
    report('error', 'SESSION_STORAGE_UNSAFE');
    return;
  }
  try {
    mkdirSync(join(options.state, session), { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    report('skipped', 'SESSION_CLAIMED');
    return;
  }
  let tunnelSpawned = false;
  const window = new DotWindow(
    options.launcher,
    () => tunnelSpawned && isOpen(),
    report,
    () => void stop('CLI_RESULT_UNAVAILABLE'),
  );
  let stopping = false;
  const server = createDotServer(window);
  server.on('request', (_request, response) => {
    response.once('finish', () => {
      if (stopping) server.closeIdleConnections();
    });
    response.once('close', () => {
      if (!response.writableFinished) report('result_unavailable', 'RESPONSE_DELIVERY_UNCONFIRMED');
    });
  });
  const finished = Promise.withResolvers<void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let tunnel: ChildProcess | undefined;
  let exited: Promise<void> | undefined;
  let unexpectedTunnelExit = false;
  const stop = async (code?: string, status = 'closed') => {
    if (stopping) return finished.promise;
    stopping = true;
    const pending = window.close();
    clearInterval(timer);
    const drained = new Promise<void>((resolve) => server.close(() => resolve()));
    const grace = setTimeout(() => {
      server.closeAllConnections();
      window.terminate('SIGTERM');
      tunnel?.kill();
    }, 75000);
    const deadline = Promise.withResolvers<void>();
    const force = setTimeout(() => {
      window.terminate('SIGKILL');
      tunnel?.kill('SIGKILL');
      tunnel?.stdin?.destroy();
      tunnel?.unref();
      deadline.resolve();
    }, 80000);
    const graceful = Promise.all([pending, drained]).then(() => {
      tunnel?.kill();
      return exited;
    });
    await Promise.race([graceful, deadline.promise]);
    clearTimeout(grace);
    clearTimeout(force);
    signal?.removeEventListener('abort', abort);
    if (unexpectedTunnelExit) report('error', 'TUNNEL_EXIT');
    else report(status, code);
    finished.resolve();
  };
  const abort = () => void stop();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    server.listen(options.port, '127.0.0.1');
    await Promise.race([once(server, 'listening'), finished.promise]);
  } catch (error) {
    signal?.removeEventListener('abort', abort);
    throw error;
  }
  if (stopping) return await finished.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('LISTEN_FAILED');
  const stopStartup = (code: string, status: string) => {
    const done = stop(code, status);
    server.closeAllConnections();
    return done;
  };
  if (!isOpen()) return await stopStartup('WINDOW_CLOSED', 'skipped');
  const url = `http://127.0.0.1:${address.port}/mcp`;
  try {
    const child = spawn(options.tunnel, [url], { stdio: ['pipe', 'ignore', 'ignore'] });
    tunnel = child;
    exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
    child.once('exit', () => {
      if (child.killed) return;
      unexpectedTunnelExit = true;
      void stop();
    });
    await Promise.race([once(child, 'spawn'), finished.promise]);
  } catch {
    return await stopStartup('TUNNEL_START_FAILED', 'error');
  }
  if (stopping) return await finished.promise;
  const startedAt = now();
  if (!isOpen(startedAt)) return await stopStartup('WINDOW_CLOSED', 'skipped');
  tunnelSpawned = true;
  timer = setInterval(() => {
    if (!isOpen()) void stop('WINDOW_CLOSED');
  }, 1000);
  report('started', undefined, startedAt);
  return { url, done: finished.promise, stop };
}

if (import.meta.main) {
  const reportStartError = (code: string) => {
    console.error(JSON.stringify({ time: new Date().toISOString(), status: 'error', code }));
    process.exitCode = 1;
  };
  const [launcher, tunnel, state, port] = process.argv.slice(2);
  if (
    process.argv.length !== 6 ||
    ![launcher, tunnel, state].every((path) => isAbsolute(path)) ||
    !/^\d+$/.test(port) ||
    Number(port) > 65535
  ) {
    reportStartError('INVALID_START_ARGUMENTS');
  } else {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    try {
      const run = await runScheduledDot({
        launcher,
        tunnel,
        state,
        port: Number(port),
        signal: controller.signal,
        log(entry) {
          console.log(JSON.stringify(entry));
          if (entry.status === 'error') process.exitCode = 1;
        },
      });
      await run?.done;
    } catch {
      reportStartError('START_FAILED');
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  }
}
