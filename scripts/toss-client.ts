import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Readable, Transform } from 'node:stream';
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createZstdDecompress,
} from 'node:zlib';
import { readBoundedUtf8 } from './read-bounded.ts';
import { accountCursorPayload } from './toss-account-pagination.ts';
import { classifyReadiness, validReadinessWait } from './toss-readiness.ts';

const STORAGE_BYTES = 16384;
const bearerTokenPattern = /^[A-Za-z0-9._~+/-]+=*$/;
const clockNanosecondsPattern = /^\d{30}$/;
const TERMINAL_ERRORS = [
  'AUTH_FAILED',
  'AUTH_STORAGE',
  'AUTH_STATE_TRANSITION_REQUIRED',
  'CLOCK_UNCERTAIN',
  'PERMISSION_DENIED',
];

export class TossError extends Error {
  readonly code: string;
  readonly providerCode?: string;
  readonly requestId?: string;
  readonly clockCause?: 'unavailable' | 'mismatch';
  constructor(
    code: string,
    providerCode?: string,
    requestId?: string,
    clockCause?: 'unavailable' | 'mismatch',
  ) {
    super(code);
    this.code = code;
    this.providerCode = providerCode;
    this.requestId = requestId;
    this.clockCause = clockCause;
  }
}
const accountScopes = [
  'holdings',
  'buying-power',
  'transactions',
  'orders',
  'conditional-orders',
] as const;
export type AccountScope = (typeof accountScopes)[number];
export function isAccountScope(value: unknown): value is AccountScope {
  return accountScopes.some((scope) => scope === value);
}
type AccountSelection = { alias: string; accountSeq: string; scopes: AccountScope[] };
function contains(json: string, values: Set<string>) {
  for (const value of values) if (json.includes(JSON.stringify(value).slice(1, -1))) return true;
  return false;
}
function accountId(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?:-[1-9]\d{0,18}|0|[1-9]\d{0,18})$/.test(value))
    return false;
  const id = BigInt(value);
  return id >= -9223372036854775808n && id <= 9223372036854775807n;
}
function accountSelection(value: unknown): AccountSelection {
  if (
    !value ||
    typeof value !== 'object' ||
    !('alias' in value) ||
    typeof value.alias !== 'string' ||
    !/^[a-z][a-z-]{0,39}$/.test(value.alias) ||
    !('accountSeq' in value) ||
    typeof value.accountSeq !== 'string' ||
    !('scopes' in value) ||
    !Array.isArray(value.scopes) ||
    !value.scopes.length ||
    !value.scopes.every(isAccountScope) ||
    new Set(value.scopes).size !== value.scopes.length
  )
    throw new TossError('ACCOUNT_SELECTION_REQUIRED');
  return { alias: value.alias, accountSeq: value.accountSeq, scopes: value.scopes };
}

type State = {
  fingerprint: string;
  version: 2;
  nextAt: null;
  clock: { id: string; nextNs: string };
  pending: boolean;
  token?: { value: string; expiresAt: number; expiresNs?: string };
};
function tokenRemaining(token: NonNullable<State['token']>) {
  const wall = token.expiresAt - Date.now();
  if (wall <= 0) return wall;
  if (token.expiresNs === undefined) return null;
  return Math.min(wall, Number(BigInt(token.expiresNs) - process.hrtime.bigint()) / 1000000);
}

function tokenStatus(token: State['token']) {
  if (!token) return 'missing';
  const remaining = tokenRemaining(token);
  if (remaining !== null && remaining <= 0) return 'expired';
  return (remaining ?? 0) > 15000 ? 'valid' : 'refresh_required';
}
type ReadinessObservation = {
  token: ReturnType<typeof tokenStatus>;
  reasons: string[];
  retryAfterMs?: number;
};
export function readinessResult(
  observation: ReadinessObservation | Pick<TossError, 'code' | 'clockCause'>,
) {
  const failed = 'code' in observation;
  const reasons = failed ? [observation.code] : observation.reasons;
  const token = failed ? 'unknown' : observation.token;
  const readiness = classifyReadiness(token, reasons);
  if (!readiness) throw new Error('Invalid readiness observation');
  return {
    data: [
      {
        readiness,
        token,
        reasons,
        ...(failed && observation.clockCause ? { clockCause: observation.clockCause } : {}),
        ...(!failed && observation.retryAfterMs !== undefined
          ? { retryAfterMs: observation.retryAfterMs }
          : {}),
      },
    ],
    ...(reasons.length ? { status: 'error' as const, error: { code: reasons[0] } } : {}),
  };
}
function clockIdentity() {
  try {
    let boot: string;
    let family: string;
    if (process.platform === 'darwin') {
      boot = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8',
        timeout: 1000,
        maxBuffer: 128,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      family = 'darwin-mach-continuous';
    } else if (process.platform === 'linux') {
      boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const namespace = readlinkSync('/proc/self/ns/time');
      if (
        !/^time:\[\d+\]$/.test(namespace) ||
        readlinkSync('/proc/self/ns/time_for_children') !== namespace
      )
        throw new TossError('CLOCK_UNCERTAIN');
      const offset = readFileSync('/proc/self/timens_offsets', 'utf8').match(
        /^monotonic[ \t]+(-?\d{1,19})[ \t]+(\d{1,9})[ \t]*$/m,
      );
      if (!offset) throw new TossError('CLOCK_UNCERTAIN');
      family = `linux-monotonic:${namespace}:${BigInt(offset[1])}:${BigInt(offset[2])}`;
    } else throw new TossError('CLOCK_UNCERTAIN');
    if (
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(boot) ||
      boot === '00000000-0000-0000-0000-000000000000'
    )
      throw new TossError('CLOCK_UNCERTAIN');
    return `${family}:${boot.toLowerCase()}`;
  } catch {
    throw new TossError('CLOCK_UNCERTAIN', undefined, undefined, 'unavailable');
  }
}
function secure(path: string, directory = false) {
  const stat = lstatSync(path);
  if (
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o777) !== (directory ? 0o700 : 0o600) ||
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
  )
    throw new TossError('AUTH_STORAGE');
}
function parseJson(text: string, provider = false) {
  return JSON.parse(text, (key, value, context?: { source?: string }) => {
    if (key !== 'accountSeq') return value;
    const id = typeof value === 'number' ? context?.source : provider ? undefined : value;
    return accountId(id) ? id : null;
  });
}
class UnlinkedProtectedFile extends TossError {
  constructor() {
    super('AUTH_STORAGE');
  }
}

function read(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.size > STORAGE_BYTES
    )
      throw new TossError('AUTH_STORAGE');
    if (stat.nlink === 0) throw new UnlinkedProtectedFile();
    if (stat.nlink !== 1) throw new TossError('AUTH_STORAGE');
    const text = readBoundedUtf8(fd, STORAGE_BYTES);
    if (text === undefined) throw new TossError('AUTH_STORAGE');
    return parseJson(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new TossError('AUTH_STORAGE');
    throw error;
  } finally {
    closeSync(fd);
  }
}
function readLatest(path: string) {
  try {
    return read(path);
  } catch (error) {
    if (!(error instanceof UnlinkedProtectedFile)) throw error;
    return read(path);
  }
}
function save(
  directory: string,
  value: unknown,
  filename = 'state.json',
  sizeError = 'AUTH_STORAGE',
) {
  try {
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized, 'utf8') > STORAGE_BYTES) throw new TossError(sizeError);
    const target = join(directory, filename);
    if (existsSync(target)) secure(target);
    const temporary = join(directory, `${randomUUID()}.tmp`);
    const fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      try {
        if ((fstatSync(fd).mode & 0o777) !== 0o600) throw new TossError('AUTH_STORAGE');
        writeFileSync(fd, serialized);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, target);
      const directoryFd = openSync(
        directory,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        fsyncSync(directoryFd);
      } finally {
        closeSync(directoryFd);
      }
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  } catch (error) {
    throw error instanceof TossError ? error : new TossError('AUTH_STORAGE');
  }
}
function lockPresent(path: string): boolean {
  try {
    secure(path, true);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function tryLock(path: string): boolean {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  return true;
}

async function withLock<T>(
  directory: string,
  name: string,
  check: () => void,
  wait: (milliseconds: number) => Promise<void>,
  operation: (retainLock: () => void) => Promise<T>,
  onReleaseFailure?: () => void,
): Promise<T> {
  const lock = join(directory, name);
  try {
    for (;;) {
      check();
      if (tryLock(lock)) break;
      if (lockPresent(lock)) await wait(25);
    }
    let retained = false;
    let result: T;
    try {
      secure(lock, true);
      result = await operation(() => {
        retained = true;
      });
    } catch (error) {
      if (!retained) rmdirSync(lock);
      throw error;
    }
    if (!retained) {
      try {
        rmdirSync(lock);
      } catch (error) {
        if (!onReleaseFailure) throw error;
        onReleaseFailure();
      }
    }
    return result;
  } catch (error) {
    throw error instanceof TossError ? error : new TossError('AUTH_STORAGE');
  }
}

class SharedRequestCoordinator {
  private readonly directory: string;
  private readonly fingerprint: string;
  private readonly clockId: string;
  private readonly check: () => void;
  private readonly wait: (milliseconds: number) => Promise<void>;
  private readonly observeToken: (token: string) => void;
  constructor(
    directory: string,
    fingerprint: string,
    check: () => void,
    wait: (milliseconds: number) => Promise<void>,
    observeToken: (token: string) => void,
  ) {
    this.directory = directory;
    this.fingerprint = fingerprint;
    this.clockId = clockIdentity();
    this.check = check;
    this.wait = wait;
    this.observeToken = observeToken;
  }
  validateForAccountSelection() {
    this.load();
  }
  inspect(): ReadinessObservation {
    const { state } = this.loadReservation();
    const reasons: string[] = [];
    if (state.pending) reasons.push('AUTH_ISSUANCE_UNKNOWN');
    const remainingNs = BigInt(state.clock.nextNs) - process.hrtime.bigint();
    if (remainingNs > 0n) reasons.push('WAIT_REQUIRED');
    let locked = false;
    for (const name of ['client.lock', 'issuance.lock', 'account.lock'])
      if (lockPresent(join(this.directory, name))) locked = true;
    if (locked) reasons.push('LOCK_PRESENT');
    const retryAfterMs = Number((remainingNs + 999999n) / 1000000n);
    return {
      token: tokenStatus(state.token),
      reasons,
      ...(validReadinessWait(reasons, retryAfterMs) ? { retryAfterMs } : {}),
    };
  }
  withTokenIssuance(operation: () => Promise<string>) {
    return withLock(this.directory, 'issuance.lock', this.check, this.wait, operation);
  }
  selectToken(select: (token: Readonly<State['token']>, pending: boolean) => string | undefined) {
    return this.locked(async (state) =>
      select(state.token ? { ...state.token } : undefined, state.pending),
    );
  }
  recordRejectedIssuance() {
    return this.locked(async (state) => {
      state.pending = false;
      save(this.directory, state);
    });
  }
  recordIssuedToken(token: NonNullable<State['token']>) {
    return this.locked(async (state) => {
      state.token = token;
      state.pending = false;
      save(this.directory, state, 'state.json', 'AUTH_RESPONSE_INVALID');
    });
  }
  async startRequest(
    token: string | undefined,
    checkRequestLimit: () => void,
    startFetch: () => void,
  ) {
    for (;;) {
      this.check();
      const delay = await this.locked(async (state, retainLock) => {
        this.check();
        const delay = Number(BigInt(state.clock.nextNs) - process.hrtime.bigint()) / 1000000;
        if (delay > 0) return delay;
        checkRequestLimit();
        const previousToken = state.token;
        if (
          token &&
          (!previousToken ||
            previousToken.value !== token ||
            (tokenRemaining(previousToken) ?? 0) <= 0)
        )
          throw new TossError('AUTH_TOKEN_UNAVAILABLE');
        const previousPending = state.pending;
        if (!token) {
          state.pending = true;
          delete state.token;
        }
        this.reserve(state);
        try {
          this.check();
        } catch (error) {
          if (!token) {
            state.pending = previousPending;
            state.token = previousToken;
            save(this.directory, state);
          }
          throw error;
        }
        if (previousToken && token && (tokenRemaining(previousToken) ?? 0) <= 0)
          throw new TossError('AUTH_TOKEN_UNAVAILABLE');
        startFetch();
        try {
          this.reserve(state);
        } catch (error) {
          retainLock();
          throw error;
        }
        return 0;
      });
      if (!delay) return;
      await this.wait(delay);
    }
  }
  publishCooldown(milliseconds: number) {
    const nextNs = (process.hrtime.bigint() + BigInt(milliseconds) * 1000000n)
      .toString()
      .padStart(30, '0');
    const observation = { fingerprint: this.fingerprint, clock: { id: this.clockId, nextNs } };
    try {
      save(this.directory, observation, `cooldown-${randomUUID()}.json`);
    } catch (error) {
      const lock = join(this.directory, 'client.lock');
      try {
        if (tryLock(lock)) {
          secure(lock, true);
          const { state } = this.loadReservation(this.load(true));
          if (nextNs > state.clock.nextNs) state.clock.nextNs = nextNs;
          save(this.directory, state);
          rmdirSync(lock);
        }
      } catch {}
      throw error;
    }
  }
  private load(requireStoredState = false, readState = read): State {
    const path = join(this.directory, 'state.json');
    try {
      secure(path);
    } catch (error) {
      if (!requireStoredState && (error as NodeJS.ErrnoException).code === 'ENOENT')
        return {
          fingerprint: this.fingerprint,
          version: 2,
          nextAt: null,
          clock: { id: this.clockId, nextNs: '0'.repeat(30) },
          pending: false,
        };
      throw error instanceof TossError ? error : new TossError('AUTH_STORAGE');
    }
    let state: ReturnType<typeof read>;
    try {
      state = readState(path);
    } catch (error) {
      throw error instanceof TossError ? error : new TossError('AUTH_STORAGE');
    }
    if (
      !state ||
      state.fingerprint !== this.fingerprint ||
      typeof state.pending !== 'boolean' ||
      (state.token !== undefined &&
        (typeof state.token?.value !== 'string' ||
          !bearerTokenPattern.test(state.token.value) ||
          !Number.isFinite(state.token.expiresAt) ||
          (state.token.expiresNs !== undefined &&
            (typeof state.token.expiresNs !== 'string' ||
              !clockNanosecondsPattern.test(state.token.expiresNs)))))
    )
      throw new TossError('AUTH_STORAGE');
    if (state.version === undefined && Number.isFinite(state.nextAt) && state.nextAt >= 0)
      throw new TossError('AUTH_STATE_TRANSITION_REQUIRED');
    if (
      state.version !== 2 ||
      state.nextAt !== null ||
      typeof state.clock?.id !== 'string' ||
      typeof state.clock?.nextNs !== 'string' ||
      !clockNanosecondsPattern.test(state.clock.nextNs)
    )
      throw new TossError('AUTH_STORAGE');
    if (state.clock.id !== this.clockId)
      throw new TossError('CLOCK_UNCERTAIN', undefined, undefined, 'mismatch');
    if (state.token) this.observeToken(state.token.value);
    return state;
  }
  private loadReservation(lockedState?: State) {
    const records = readdirSync(this.directory).filter((name) =>
      /^cooldown-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/.test(name),
    );
    let disappeared = false;
    let latest = '0'.repeat(30);
    for (const name of records) {
      let record: ReturnType<typeof read>;
      try {
        record = read(join(this.directory, name));
      } catch (error) {
        if (
          lockedState ||
          (!(error instanceof UnlinkedProtectedFile) &&
            (error as NodeJS.ErrnoException).code !== 'ENOENT')
        )
          throw error;
        disappeared = true;
        continue;
      }
      if (
        record?.fingerprint !== this.fingerprint ||
        typeof record.clock?.id !== 'string' ||
        typeof record.clock?.nextNs !== 'string' ||
        !clockNanosecondsPattern.test(record.clock.nextNs)
      )
        throw new TossError('AUTH_STORAGE');
      if (record.clock.id !== this.clockId)
        throw new TossError('CLOCK_UNCERTAIN', undefined, undefined, 'mismatch');
      if (record.clock.nextNs > latest) latest = record.clock.nextNs;
    }
    const state = lockedState ?? this.load(disappeared, readLatest);
    if (latest > state.clock.nextNs) state.clock.nextNs = latest;
    return { state, records };
  }
  private locked<T>(operation: (state: State, retainLock: () => void) => Promise<T>) {
    return withLock(this.directory, 'client.lock', this.check, this.wait, (retainLock) => {
      const { state, records } = this.loadReservation(this.load());
      if (records.length) {
        save(this.directory, state);
        for (const name of records) unlinkSync(join(this.directory, name));
      }
      return operation(state, retainLock);
    });
  }
  private reserve(state: State) {
    state.clock.nextNs = (process.hrtime.bigint() + 1000000000n).toString().padStart(30, '0');
    save(this.directory, state);
  }
}

function accessFailureCode(status: number) {
  if (status === 401) return 'AUTH_FAILED';
  if (status === 403) return 'PERMISSION_DENIED';
}

function retryableStatus(status: number) {
  return status === 429 || status >= 500;
}

const decoders = new Map<string, () => Transform>([
  ['gzip', createGunzip],
  ['x-gzip', createGunzip],
  ['deflate', createInflate],
  ['x-deflate', createInflate],
  ['br', createBrotliDecompress],
  ['zstd', createZstdDecompress],
]);
function decodedBody(incoming: IncomingMessage, encoding: string | null) {
  if (!encoding) return incoming;
  const encodings = encoding
    .toLowerCase()
    .split(',')
    .map((value) => value.trim())
    .reverse();
  if (encodings.length > 5) throw new TossError('RESPONSE_INVALID');
  const streams = [];
  for (const name of encodings) {
    const decoder = decoders.get(name);
    if (!decoder) return incoming;
    streams.push(decoder);
  }
  let body: Readable = incoming;
  for (const decoder of streams) body = body.compose(decoder());
  return body;
}

function sendOnce(
  url: URL,
  method: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  body?: string,
) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      url,
      { method, headers: { 'accept-encoding': 'gzip, deflate, br, zstd', ...headers }, signal },
      resolve,
    );
    req.once('error', reject);
    req.end(body);
  });
}

function failure(response: Pick<Response, 'status' | 'headers'>, body: unknown) {
  const envelope = body && typeof body === 'object' && 'error' in body ? body.error : undefined;
  const raw =
    envelope && typeof envelope === 'object' && 'code' in envelope
      ? envelope.code
      : typeof envelope === 'string'
        ? envelope
        : undefined;
  const providerCode =
    typeof raw === 'string' && /^[a-z][a-z0-9_-]{0,79}$/.test(raw) ? raw : undefined;
  const requestId = [
    envelope && typeof envelope === 'object' && 'requestId' in envelope
      ? envelope.requestId
      : undefined,
    response.headers.get('X-Request-Id'),
    response.headers.get('referenceId'),
    response.headers.get('x-amz-cf-id'),
  ].find((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id));
  const accessCode = accessFailureCode(response.status);
  let code = 'UPSTREAM_ERROR';
  if (accessCode) code = accessCode;
  else if (response.status === 421) code = 'UPSTREAM_ERROR';
  else if (providerCode === 'account-not-found' || providerCode === 'account-header-required')
    code = 'ACCOUNT_SELECTION_REQUIRED';
  else if (
    providerCode?.startsWith('unsupported-') ||
    (response.status === 404 && providerCode === 'edge-blocked')
  )
    code = 'UNSUPPORTED';
  else if (response.status === 400) code = 'INPUT_INVALID';
  else if (response.status === 404) code = 'NOT_FOUND';
  else if (response.status === 429) code = 'RATE_LIMIT';
  return new TossError(code, providerCode, requestId);
}

export class TossClient {
  private readonly secrets = new Set<string>();
  private readonly accountIdentifiers = new Set<string>();
  private readonly directory: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly fingerprint: string;
  private readonly signal: AbortSignal;
  private readonly startedWall = Date.now();
  private readonly started = performance.now();
  private readonly startedShared = process.hrtime.bigint();
  private readonly coordination: SharedRequestCoordinator;
  private readonly timeout: number;
  private readonly maxRequests: number;
  private requests = 0;
  private stopped?: TossError;
  constructor(
    directory: string | undefined,
    signal = new AbortController().signal,
    mode: 'single' | 'batch' = 'single',
  ) {
    this.signal = signal;
    this.timeout = mode === 'batch' ? 120000 : 60000;
    this.maxRequests = mode === 'batch' ? 40 : 10;
    try {
      if (!directory || !isAbsolute(directory) || realpathSync(directory) !== resolve(directory))
        throw new TossError('AUTH_STORAGE');
      for (let parent = directory; ; parent = dirname(parent)) {
        if (
          existsSync(join(parent, '.git')) ||
          (lstatSync(join(parent, 'HEAD'), { throwIfNoEntry: false })?.isFile() &&
            lstatSync(join(parent, 'objects'), { throwIfNoEntry: false })?.isDirectory())
        )
          throw new TossError('AUTH_STORAGE');
        if (parent === dirname(parent)) break;
      }
      secure(directory, true);
      const value = read(join(directory, 'credentials.json'));
      if (
        typeof value?.clientId !== 'string' ||
        !value.clientId ||
        typeof value?.clientSecret !== 'string' ||
        !value.clientSecret
      )
        throw new TossError('AUTH_CONFIG');
      this.clientId = value.clientId;
      this.clientSecret = value.clientSecret;
      this.directory = directory;
      this.fingerprint = createHash('sha256')
        .update(JSON.stringify([this.clientId, this.clientSecret]))
        .digest('hex');
      this.secrets.add(this.clientId).add(this.clientSecret);
      this.coordination = new SharedRequestCoordinator(
        directory,
        this.fingerprint,
        () => this.check(),
        (milliseconds) => this.wait(milliseconds),
        (token) => this.secrets.add(token),
      );
    } catch (error) {
      throw error instanceof TossError ? error : new TossError('AUTH_STORAGE');
    }
  }
  async selectAccount(
    path: string,
    prepareOutput: (selection: Pick<AccountSelection, 'alias' | 'scopes'>) => string,
  ) {
    let selected: AccountSelection;
    try {
      selected = accountSelection(read(path));
    } catch {
      throw new TossError('ACCOUNT_SELECTION_REQUIRED');
    }
    this.coordination.validateForAccountSelection();
    const output = prepareOutput({ alias: selected.alias, scopes: selected.scopes });
    let lockCleanupFailed = false;
    await withLock(
      this.directory,
      'account.lock',
      () => this.check(),
      (milliseconds) => this.wait(milliseconds),
      async () => {
        this.check();
        save(this.directory, { ...selected, fingerprint: this.fingerprint }, 'account.json');
      },
      () => {
        lockCleanupFailed = true;
      },
    );
    return { output, lockCleanupFailed };
  }
  containsSecret(json: string) {
    return contains(json, this.secrets);
  }
  readiness() {
    try {
      return { ...readinessResult(this.coordination.inspect()), omissions: [] };
    } catch (error) {
      throw error instanceof TossError ? error : new TossError('AUTH_STORAGE');
    }
  }
  containsAccountIdentifier(json: string) {
    return contains(json, this.accountIdentifiers);
  }
  async queryAccount<T extends { data: unknown[]; page?: { nextCursor?: unknown } }>(
    request: { scope: AccountScope; endpoint: string; query: URLSearchParams; context?: string },
    parse: (value: unknown) => T,
    onSelected: ((alias: string) => void) | undefined,
    account = this.selectedAccount(),
  ) {
    const { scope, endpoint, query, context } = request;
    if (!account.scopes.includes(scope)) throw new TossError('ACCOUNT_SCOPE_DENIED');
    if (
      context !== undefined &&
      context !==
        this.accountCursorContext(account.accountSeq, query, query.get('cursor') ?? '', endpoint)
    )
      throw new TossError('INPUT_INVALID');
    onSelected?.(account.alias);
    const accounts = await this.get('/api/v1/accounts');
    if (
      !Array.isArray(accounts) ||
      accounts.some(
        (row) =>
          typeof row?.accountSeq !== 'string' ||
          typeof row.accountNo !== 'string' ||
          !row.accountNo ||
          typeof row.accountType !== 'string' ||
          !row.accountType,
      )
    )
      throw new TossError('RESPONSE_INVALID');
    let matches = 0;
    for (const row of accounts) {
      this.secrets.add(row.accountNo);
      this.accountIdentifiers.add(row.accountSeq);
      if (row.accountSeq === account.accountSeq) matches++;
    }
    if (matches === 0) throw new TossError('ACCOUNT_SELECTION_REQUIRED');
    if (matches !== 1) throw new TossError('RESPONSE_INVALID');
    const result = parse(await this.request(`${endpoint}?${query}`, account.accountSeq));
    const cursor = result.page?.nextCursor;
    if (typeof cursor !== 'string') return result;
    if (this.accountIdentifiers.has(cursor)) throw new TossError('SENSITIVE_OUTPUT');
    return {
      ...result,
      page: {
        ...result.page,
        context: this.accountCursorContext(account.accountSeq, query, cursor, endpoint),
      },
    };
  }
  selectedAccount() {
    let selected: AccountSelection;
    try {
      const value = readLatest(join(this.directory, 'account.json'));
      if (value?.fingerprint !== this.fingerprint)
        throw new TossError('ACCOUNT_SELECTION_REQUIRED');
      selected = accountSelection(value);
    } catch {
      throw new TossError('ACCOUNT_SELECTION_REQUIRED');
    }
    this.accountIdentifiers.add(selected.accountSeq);
    return selected;
  }
  private accountCursorContext(
    accountSeq: string,
    query: URLSearchParams,
    cursor: string,
    endpoint: string,
  ) {
    return createHmac('sha256', this.clientSecret)
      .update(accountCursorPayload(this.clientId, accountSeq, query, cursor, endpoint))
      .digest('hex');
  }
  private remaining() {
    return Math.min(
      this.timeout - (performance.now() - this.started),
      this.startedWall + this.timeout - Date.now(),
      this.timeout - Number(process.hrtime.bigint() - this.startedShared) / 1000000,
    );
  }
  check() {
    if (this.stopped) throw this.stopped;
    if (this.signal.aborted) throw new TossError('INTERRUPTED');
    if (this.remaining() <= 0) throw new TossError('TIMEOUT');
  }
  checkAvailable() {
    this.check();
    if (this.requests >= this.maxRequests) throw new TossError('REQUEST_LIMIT');
  }
  private async wait(milliseconds: number) {
    this.check();
    if (milliseconds >= this.remaining()) {
      this.stopped = new TossError('TIMEOUT');
      throw this.stopped;
    }
    await new Promise<void>((resolveWait, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(new TossError('INTERRUPTED'));
      };
      const timer = setTimeout(() => {
        this.signal.removeEventListener('abort', abort);
        resolveWait();
      }, milliseconds);
      this.signal.addEventListener('abort', abort, { once: true });
    });
    this.check();
  }
  private async transmit(path: string, token?: string, account?: string) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { promise: deadline, reject: rejectDeadline } = Promise.withResolvers<never>();
    void deadline.catch(() => {});
    const abort = () =>
      rejectDeadline(new TossError(this.signal.aborted ? 'INTERRUPTED' : 'TIMEOUT'));
    signal.addEventListener('abort', abort, { once: true });
    let flight: Promise<IncomingMessage> | undefined;
    let receivedResponse: Pick<Response, 'status' | 'ok' | 'headers'> | undefined;
    let requestShared = 0n;
    let requestWall = 0,
      requestStarted = 0,
      requestLimit = 0;
    const checkRequest = () => {
      this.check();
      if (signal.aborted) throw new TossError(this.signal.aborted ? 'INTERRUPTED' : 'TIMEOUT');
      if (Math.max(Date.now() - requestWall, performance.now() - requestStarted) >= requestLimit)
        throw new TossError('TIMEOUT');
    };
    try {
      await this.coordination.startRequest(
        token,
        () => {
          if (this.requests >= this.maxRequests) throw new TossError('REQUEST_LIMIT');
        },
        () => {
          this.requests++;
          requestWall = Date.now();
          requestShared = process.hrtime.bigint();
          requestStarted = performance.now();
          requestLimit = Math.max(1, Math.floor(Math.min(15000, this.remaining())));
          timer = setTimeout(() => controller.abort(), requestLimit);
          flight = sendOnce(
            new URL(`https://openapi.tossinvest.com${path}`),
            token ? 'GET' : 'POST',
            token
              ? {
                  authorization: `Bearer ${token}`,
                  ...(account === undefined ? {} : { 'X-Tossinvest-Account': account }),
                }
              : { 'content-type': 'application/x-www-form-urlencoded' },
            signal,
            token
              ? undefined
              : new URLSearchParams({
                  grant_type: 'client_credentials',
                  client_id: this.clientId,
                  client_secret: this.clientSecret,
                }).toString(),
          );
          void flight.catch(() => {});
        },
      );
      const result = await Promise.race([
        deadline,
        (async () => {
          const incoming = await flight;
          if (!incoming?.statusCode) throw new TossError('NETWORK_ERROR');
          const status = incoming.statusCode;
          if ([301, 302, 303, 307, 308].includes(status) && incoming.headers.location)
            throw new TossError('NETWORK_ERROR');
          const headers = new Headers();
          for (let i = 0; i < incoming.rawHeaders.length; i += 2)
            headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
          const response = { status, ok: status >= 200 && status < 300, headers };
          receivedResponse = response;
          let cooldownMs = 0;
          let oversized = false;
          for (const name of ['Retry-After', 'X-RateLimit-Reset']) {
            const value = response.headers.get(name);
            if (value === null || !/^\d+(?:\.\d+)?$/.test(value)) continue;
            const milliseconds = Math.ceil(Number(value) * 1000);
            if (Number.isSafeInteger(milliseconds)) cooldownMs = Math.max(cooldownMs, milliseconds);
            else oversized = true;
          }
          if (cooldownMs > 0) this.coordination.publishCooldown(cooldownMs);
          if (oversized) throw new TossError('RESPONSE_INVALID');
          checkRequest();
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          for await (const chunk of decodedBody(incoming, headers.get('content-encoding'))) {
            checkRequest();
            bytes += chunk.length;
            if (bytes > 1048576) {
              if (response.status === 421 || (token && retryableStatus(response.status)))
                return { response, body: undefined };
              throw new TossError('RESPONSE_INVALID');
            }
            chunks.push(chunk);
          }
          checkRequest();
          let body: unknown;
          try {
            body = parseJson(
              new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
              true,
            );
          } catch {
            if (response.ok) throw new TossError('RESPONSE_INVALID');
          }
          return { response, body };
        })(),
      ]);
      checkRequest();
      return { ...result, requestWall, requestShared };
    } catch (error) {
      if (
        receivedResponse &&
        accessFailureCode(receivedResponse.status) &&
        !this.signal.aborted &&
        !(error instanceof TossError && error.code === 'AUTH_STORAGE')
      ) {
        controller.abort();
        return { response: receivedResponse, body: undefined, requestWall, requestShared };
      }
      if (error instanceof TossError && TERMINAL_ERRORS.includes(error.code)) this.stopped = error;
      try {
        if (flight) checkRequest();
        else this.check();
      } finally {
        controller.abort();
      }
      if (receivedResponse?.status === 421 && !(error instanceof TossError))
        return { response: receivedResponse, body: undefined, requestWall, requestShared };
      throw error instanceof TossError ? error : new TossError('NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }
  private async token(recovery?: { rejected?: string }): Promise<string> {
    return this.coordination
      .withTokenIssuance(async () => {
        const cached = await this.coordination.selectToken((token, pending) => {
          if (
            token &&
            token.value !== recovery?.rejected &&
            (recovery ? (tokenRemaining(token) ?? 0) > 0 : tokenStatus(token) === 'valid')
          )
            return token.value;
          if (pending) throw new TossError('AUTH_ISSUANCE_UNKNOWN');
          return undefined;
        });
        if (cached) return cached;
        const {
          response,
          body,
          requestWall: issuedAt,
          requestShared,
        } = await this.transmit('/oauth2/token');
        if (!response.ok) {
          if (response.status >= 400 && response.status < 500)
            await this.coordination.recordRejectedIssuance().catch((error) => {
              if (
                !(error instanceof TossError) ||
                error.code !== 'TIMEOUT' ||
                !accessFailureCode(response.status)
              )
                throw error;
            });
          throw failure(response, body);
        }
        if (
          !body ||
          typeof body !== 'object' ||
          !('access_token' in body) ||
          !('token_type' in body) ||
          !('expires_in' in body) ||
          typeof body.expires_in !== 'number' ||
          typeof body.access_token !== 'string' ||
          !bearerTokenPattern.test(body.access_token) ||
          body.token_type !== 'Bearer' ||
          !Number.isSafeInteger(body.expires_in) ||
          body.expires_in <= 0 ||
          !Number.isSafeInteger(issuedAt + body.expires_in * 1000)
        )
          throw new TossError('AUTH_RESPONSE_INVALID');
        const token = body.access_token;
        const expiresAt = issuedAt + body.expires_in * 1000;
        this.secrets.add(token);
        const expiresNs = (requestShared + BigInt(body.expires_in) * 1000000000n)
          .toString()
          .padStart(30, '0');
        await this.coordination.recordIssuedToken({ value: token, expiresAt, expiresNs });
        return token;
      })
      .catch((error: TossError) => {
        this.stopped = error;
        throw error;
      });
  }
  get(path: string) {
    return this.request(path);
  }
  private async request(path: string, account?: string) {
    try {
      if (!path.startsWith('/api/v1/') || /[\r\n#]/.test(path))
        throw new TossError('INPUT_INVALID');
      let token = await this.token();
      let reselected = false,
        recovered = false,
        retried = false;
      for (;;) {
        let result: { response: Pick<Response, 'status' | 'ok' | 'headers'>; body: unknown };
        try {
          result = await this.transmit(path, token, account);
        } catch (error) {
          if (error instanceof TossError && error.code === 'AUTH_TOKEN_UNAVAILABLE') {
            if (reselected) {
              this.stopped = error;
              throw error;
            }
            reselected = true;
            token = await this.token({});
            continue;
          }
          if (error instanceof TossError && error.code === 'NETWORK_ERROR' && !retried) {
            retried = true;
            continue;
          }
          throw error;
        }
        const { response, body } = result;
        if (response.ok) {
          if (!body || typeof body !== 'object' || !('result' in body) || 'error' in body)
            throw new TossError('RESPONSE_INVALID');
          return body.result;
        }
        const error = failure(response, body);
        if (response.status === 401 && error.providerCode === 'expired-token' && !recovered) {
          recovered = true;
          token = await this.token({ rejected: token });
        } else if (retryableStatus(response.status) && !retried) {
          retried = true;
        } else throw error;
      }
    } catch (error) {
      if (error instanceof TossError && TERMINAL_ERRORS.includes(error.code)) this.stopped = error;
      throw error;
    }
  }
}
