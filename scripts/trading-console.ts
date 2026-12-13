import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { type ConsoleStatus, deniedPage, loginPage, statusPage } from './trading-console-page.ts';

export type TradingConsoleState = Omit<ConsoleStatus, 'strategyApproved' | 'liveOrders'> & {
  accountId: string;
  approvedStrategyVersion: string | null;
};

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

async function authenticate(req: IncomingMessage, expected: Buffer) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded')
    return false;
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 4096) return false;
  }
  const password = new URLSearchParams(body).get('password');
  return password !== null && timingSafeEqual(digest(password), expected);
}

export async function startTradingConsole({
  passphrase,
  approvedAccountId,
  readStatus,
}: {
  passphrase: string;
  approvedAccountId: string | null;
  readStatus: () => TradingConsoleState | null;
}) {
  if (passphrase.trim().length < 16 || passphrase.length > 256 || /[\r\n]/.test(passphrase)) {
    throw new Error('접속 암호는 한 줄로 16~256자를 입력하세요.');
  }
  const expected = digest(passphrase);
  const lifetime = 15 * 60;
  let session: { cookie: string; expiresAt: number } | undefined;
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const host = `127.0.0.1:${req.socket.localPort}`;
    if (
      req.headers.host !== host ||
      (req.method === 'POST' && req.headers.origin !== `http://${host}`)
    ) {
      res.writeHead(403).end();
      return;
    }
    const cookieName = `scout_${req.socket.localPort}`;
    if (req.method === 'POST' && req.url === '/session') {
      if (!(await authenticate(req, expected).catch(() => false))) {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }).end(loginPage(true));
        return;
      }
      session = {
        cookie: `${cookieName}=${randomBytes(32).toString('hex')}`,
        expiresAt: Date.now() + lifetime * 1000,
      };
      res
        .writeHead(303, {
          Location: '/',
          'Set-Cookie': `${session.cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${lifetime}`,
        })
        .end();
      return;
    }
    const logout = req.method === 'POST' && req.url === '/logout';
    if (!logout && (req.method !== 'GET' || (req.url !== '/' && req.url !== '/status'))) {
      res.writeHead(404).end();
      return;
    }
    const json = req.url === '/status';
    res.setHeader('Content-Type', json ? 'application/json' : 'text/html; charset=utf-8');
    if (
      !session ||
      Date.now() >= session.expiresAt ||
      !req.headers.cookie?.split(/; */).includes(session.cookie)
    ) {
      if (json) res.writeHead(401).end(JSON.stringify({ error: 'unauthenticated' }));
      else res.end(loginPage());
      return;
    }
    if (logout) {
      session = undefined;
      res
        .writeHead(303, {
          Location: '/',
          'Set-Cookie': `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
        })
        .end();
      return;
    }
    if (!json)
      res.setHeader('Refresh', `${Math.ceil((session.expiresAt - Date.now()) / 1000)}; url=/`);
    let state: TradingConsoleState | null;
    try {
      state = readStatus();
    } catch {
      state = null;
    }
    if (!state || !approvedAccountId?.trim() || state.accountId !== approvedAccountId) {
      const error = state ? 'account_not_approved' : 'status_unknown';
      res.writeHead(state ? 403 : 503).end(json ? JSON.stringify({ error }) : deniedPage(error));
      return;
    }
    const status: ConsoleStatus = {
      mode: state.mode,
      accountLabel: state.accountLabel,
      strategyVersion: state.strategyVersion,
      strategyApproved:
        state.strategyVersion.trim().length > 0 &&
        state.strategyVersion === state.approvedStrategyVersion,
      supervision: state.supervision,
      restrictions: state.restrictions,
      liveOrders: false,
    };
    res.end(json ? JSON.stringify(status) : statusPage(status));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

if (import.meta.main) {
  try {
    if (process.stdin.isTTY)
      throw new Error('합성 검사 전용 접속 암호를 표준 입력으로 전달하세요.');
    const server = await startTradingConsole({
      passphrase: readFileSync(0, 'utf8').replace(/\r?\n$/, ''),
      approvedAccountId: 'synthetic-1',
      readStatus: () => ({
        accountId: 'synthetic-1',
        accountLabel: '합성 계좌 A',
        mode: 'paper',
        strategyVersion: '눌림목 스윙 v1.0',
        approvedStrategyVersion: null,
        supervision: 'not_required',
        restrictions: ['전략 승인 전까지 모의 매매를 보류합니다.'],
      }),
    });
    const address = server.address();
    if (address && typeof address !== 'string') console.log(`http://127.0.0.1:${address.port}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : '운용 화면을 시작할 수 없습니다.');
    process.exitCode = 1;
  }
}
