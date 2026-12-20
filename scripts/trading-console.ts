import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { validDate } from './toss-sessions.ts';
import { reconcileTradingAccount, type TradingAccountSnapshot } from './trading-account.ts';
import { readTradingAdjudication, submitTradingDecision } from './trading-adjudication.ts';
import { tradingAdjudicationPage } from './trading-adjudication-page.ts';
import {
  type ConsoleStatus,
  deniedPage,
  loginPage,
  page,
  statusPage,
} from './trading-console-page.ts';
import { controlStatus, type TradingControlSource } from './trading-control.ts';
import {
  flushTradingNotifications,
  monitorTradingNotifications,
} from './trading-notification-workflow.ts';
import {
  readTradingOwner,
  readTradingSnapshot,
  submitTradingControl,
  submitTradingSupervision,
} from './trading-order-owner.ts';
import {
  type PilotSource,
  pilotReportJson,
  watchPilotRetention,
} from './trading-pilot-retention.ts';
import { readTradingReport, type TradingReportSource } from './trading-report.ts';
import { readTradingReportConfig } from './trading-report-config.ts';
import { reportDayPage, reportPage, unavailableReportPage } from './trading-report-page.ts';
import {
  currentStart,
  type SupervisionSettings,
  supervisionStatus,
} from './trading-supervision.ts';
import { currentTradingSlot, runTradingOrderJob } from './trading-transition.ts';
import { unattendedStatus } from './trading-unattended.ts';

export type TradingConsoleState = Omit<
  ConsoleStatus,
  'strategyApproved' | 'liveOrders' | 'account' | 'control' | 'limited' | 'unattended'
> & {
  accountId: string;
  account?: { asOf: string; snapshot: TradingAccountSnapshot };
  approvedStrategyVersion: string | null;
};

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

function accountStatus(state: TradingConsoleState): ConsoleStatus['account'] {
  if (!state.account) return;
  if (state.mode !== 'paper') return { blockedReason: 'live_unverified' };
  const { asOf, snapshot } = state.account;
  return reconcileTradingAccount({ accountId: state.accountId, asOf, snapshot }, [], 0n).summary;
}

async function readForm(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded')
    return null;
  req.setEncoding('utf8');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 4096) return null;
  }
  return new URLSearchParams(body);
}

async function authenticate(req: IncomingMessage, expected: Buffer) {
  const password = (await readForm(req))?.get('password') ?? null;
  return password !== null && timingSafeEqual(digest(password), expected);
}

export async function startTradingConsole({
  passphrase,
  approvedAccountId,
  readStatus,
  forwardReport,
  pilotReport,
  adjudicationDirectory,
  control,
  supervision,
}: {
  passphrase: string;
  approvedAccountId: string | null;
  readStatus: () => TradingConsoleState | null;
  forwardReport?: TradingReportSource;
  pilotReport?: PilotSource;
  adjudicationDirectory?: string;
  control?: TradingControlSource;
  supervision?: SupervisionSettings;
}) {
  if (passphrase.trim().length < 16 || passphrase.length > 256 || /[\r\n]/.test(passphrase)) {
    throw new Error('접속 암호는 한 줄로 16~256자를 입력하세요.');
  }
  const pilot = pilotReport && { ...pilotReport };
  const limited =
    supervision && control && forwardReport && adjudicationDirectory
      ? { settings: supervision, control, report: forwardReport, adjudicationDirectory }
      : undefined;
  const expected = digest(passphrase);
  const lifetime = 15 * 60;
  let session:
    | { cookie: string; nonce: string; expiresAt: number; stops: Map<string, string> }
    | undefined;
  let stream:
    | {
        id: string;
        pulse: string;
        lastSeen: number;
        login: NonNullable<typeof session>;
        response: ServerResponse;
      }
    | undefined;
  function connected(id: string) {
    const now = Date.now();
    if (
      !stream ||
      stream.id !== id ||
      !session ||
      stream.login !== session ||
      stream.response.destroyed ||
      stream.response.writableEnded ||
      !stream.response.socket?.writable ||
      !server.listening ||
      now >= session.expiresAt ||
      now < stream.lastSeen ||
      now - stream.lastSeen >= 5000
    )
      return false;
    return currentConsole();
  }
  function currentConsole(unattended = false) {
    const state = readStatus();
    return (
      state?.mode === 'paper' &&
      (!unattended || state.restrictions.length === 0) &&
      state.accountId === approvedAccountId &&
      state.accountId === control?.scope.accountId &&
      state.strategyVersion === control.scope.strategyVersion
    );
  }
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
      stream?.response.end();
      session = {
        cookie: `${cookieName}=${randomBytes(32).toString('hex')}`,
        stops: new Map(),
        nonce: randomBytes(24).toString('hex'),
        expiresAt: Date.now() + lifetime * 1000,
      };
      res
        .writeHead(303, {
          Location: adjudicationDirectory ? '/adjudication' : '/',
          'Set-Cookie': `${session.cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${lifetime}`,
        })
        .end();
      return;
    }
    const review =
      adjudicationDirectory &&
      req.url === '/adjudication' &&
      (req.method === 'GET' || req.method === 'POST');
    const supervise = limited && req.url === '/supervision' && req.method === 'POST';
    const approveUnattended = !!limited && req.url === '/unattended' && req.method === 'POST';
    const pulse = limited && req.url === '/supervision/pulse' && req.method === 'POST';
    const action =
      pulse ||
      supervise ||
      approveUnattended ||
      (control && req.url === '/control' && req.method === 'POST');
    const logout = req.method === 'POST' && req.url === '/logout';
    const date = req.url?.startsWith('/reports/') ? req.url.slice(9) : undefined;
    const pilotRequest = pilot && req.url === '/pilot.json';
    const reportRequest =
      forwardReport && (req.url === '/reports' || req.url === '/reports.json' || validDate(date));
    if (
      !action &&
      !logout &&
      !review &&
      (req.method !== 'GET' ||
        (req.url !== '/' && req.url !== '/status' && !reportRequest && !pilotRequest))
    ) {
      res.writeHead(404).end();
      return;
    }
    const json = pilotRequest || req.url === '/status' || req.url === '/reports.json';
    res.setHeader('Content-Type', json ? 'application/json' : 'text/html; charset=utf-8');
    if (
      !session ||
      Date.now() >= session.expiresAt ||
      !req.headers.cookie?.split(/; */).includes(session.cookie)
    ) {
      if (action || (review && req.method === 'POST')) res.writeHead(401).end();
      else if (json) res.writeHead(401).end(JSON.stringify({ error: 'unauthenticated' }));
      else res.end(loginPage());
      return;
    }
    if (logout) {
      stream?.response.end();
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
    let form: URLSearchParams | null = null;
    if (action || (review && req.method === 'POST')) {
      const current = session;
      form = await readForm(req).catch(() => null);
      if (!form || session !== current || Date.now() >= current.expiresAt) {
        res.writeHead(403).end();
        return;
      }
    }
    if (pulse) {
      try {
        if (
          stream &&
          form?.size === 1 &&
          form.get('pulse') === stream.pulse &&
          connected(stream.id)
        ) {
          stream.lastSeen = Date.now();
          res.writeHead(204).end();
          return;
        }
      } catch {
        stream?.response.end();
      }
      res.writeHead(403).end();
      return;
    }
    function currentState() {
      const state = readStatus();
      if (
        adjudicationDirectory &&
        !review &&
        !pilotRequest &&
        !reportRequest &&
        state?.mode === 'paper' &&
        state.accountId === approvedAccountId
      ) {
        const { adopted } = readTradingAdjudication(adjudicationDirectory, state.accountId);
        return { ...state, approvedStrategyVersion: adopted };
      }
      return state;
    }
    let state: TradingConsoleState | null;
    try {
      state = currentState();
    } catch {
      state = null;
    }
    if (!state || !approvedAccountId?.trim() || state.accountId !== approvedAccountId) {
      stream?.response.end();
      const error = state ? 'account_not_approved' : 'status_unknown';
      res.writeHead(state ? 403 : 503).end(json ? JSON.stringify({ error }) : deniedPage(error));
      return;
    }
    if (review && adjudicationDirectory) {
      if (state.mode !== 'paper') {
        res.writeHead(403).end();
        return;
      }
      try {
        if (!form)
          res.end(
            tradingAdjudicationPage(
              readTradingAdjudication(adjudicationDirectory, approvedAccountId),
              state.accountLabel,
            ),
          );
        else if (submitTradingDecision(adjudicationDirectory, approvedAccountId, form))
          res.writeHead(303, { Location: '/adjudication' }).end();
        else res.writeHead(409).end('전략과 판정 상태를 다시 확인하세요.');
      } catch {
        res.writeHead(503).end('전략 판정 기록을 확인할 수 없습니다.');
      }
      return;
    }
    if (pilotRequest) {
      if (state.mode !== 'paper' || pilot.accountId !== state.accountId) {
        res.writeHead(403).end();
        return;
      }
      try {
        res.end(pilotReportJson(pilot));
      } catch {
        res.writeHead(503).end(JSON.stringify({ error: 'pilot_unavailable' }));
      }
      return;
    }
    if (reportRequest) {
      try {
        if (state.mode !== 'paper') throw new Error('REPORT_SCOPE_MISMATCH');
        const report = readTradingReport(forwardReport, state);
        if (json) res.end(JSON.stringify(report));
        else if (date === undefined) res.end(reportPage(report, state.accountLabel));
        else {
          const day = report.days.find((row) => row.date === date);
          if (day) res.end(reportDayPage(report, day, state.accountLabel));
          else res.writeHead(404).end(unavailableReportPage('date'));
        }
      } catch (error) {
        const denied = error instanceof Error && error.message === 'REPORT_SCOPE_MISMATCH';
        res
          .writeHead(denied ? 403 : 503)
          .end(
            json
              ? JSON.stringify({ error: denied ? 'report_scope_mismatch' : 'report_unavailable' })
              : unavailableReportPage(denied ? 'scope' : 'source'),
          );
      }
      return;
    }
    let started: string | undefined;
    let connectedNow = false;
    let unattended: ConsoleStatus['unattended'];
    let limits: ConsoleStatus['limited'];
    let currentControl: ConsoleStatus['control'];
    if (control) {
      const { directory, scope } = control;
      if (
        state.mode !== 'paper' ||
        scope.accountId !== approvedAccountId ||
        scope.strategyVersion !== state.strategyVersion
      ) {
        res.writeHead(403).end();
        return;
      }
      try {
        if (form) {
          if (
            form.getAll('nonce').length !== 1 ||
            form.get('nonce') !== session.nonce ||
            (form.get('action') !== 'stop' &&
              state.approvedStrategyVersion !== scope.strategyVersion)
          ) {
            res.writeHead(403).end();
            return;
          }
          form.delete('nonce');

          if ((supervise || approveUnattended) && limited) {
            const id =
              !(approveUnattended && state.restrictions.length) &&
              submitTradingSupervision(limited, form, approveUnattended);
            if (!id) {
              res.writeHead(409).end('현재 승인 범위를 다시 확인하세요.');
              return;
            }
            stream?.response.end();
            if (id === true) {
              res.writeHead(303, { Location: '/' }).end();
              return;
            }
            started = id;
          }
        }
        if (form && !supervise) {
          let snapshot: TradingAccountSnapshot | undefined;
          if (form.get('action') === 'approve_loss' || form.get('action') === 'approve_reset') {
            const current = session;
            snapshot = await readTradingSnapshot(control);
            const updated = currentState();
            if (
              current !== session ||
              Date.now() >= current.expiresAt ||
              updated?.mode !== 'paper' ||
              updated.accountId !== scope.accountId ||
              updated.strategyVersion !== scope.strategyVersion ||
              updated.approvedStrategyVersion !== scope.strategyVersion
            ) {
              res.writeHead(403).end();
              return;
            }
          }
          if (!submitTradingControl(control, form, snapshot, session.stops)) {
            res
              .writeHead(409)
              .end(
                page(
                  '<section><h1>제어 요청을 적용하지 않았습니다</h1><p>현재 제한을 다시 확인하세요.</p><a href="/">운용 현황</a></section>',
                ),
              );
            return;
          }
          const stopped = form.get('action') === 'stop';
          if (stopped) {
            session.stops.clear();
            stream?.response.end();
          }
          try {
            if (stopped) await monitorTradingNotifications(control);
            else await flushTradingNotifications(control);
          } catch {
            res
              .writeHead(202)
              .end(
                stopped
                  ? '긴급 중지를 저장했습니다. 취소와 대조 진행 상황을 다시 확인하세요. <a href="/">운용 현황</a>'
                  : '제어 변경을 저장했습니다. 알림과 현재 제한을 다시 확인하세요. <a href="/">운용 현황</a>',
              );
            return;
          }
          res.writeHead(303, { Location: '/' }).end();
          return;
        }
        const record = readTradingOwner(directory, scope);
        currentControl = controlStatus(scope, record);
        if (limited) {
          limits = supervisionStatus(limited, record);
          unattended = unattendedStatus(limited, record, limits);
          const id = started || stream?.id;
          connectedNow =
            !!id &&
            limits.approved &&
            currentStart(record, limits.target, id) &&
            (id === started || connected(id));
        }
      } catch {
        if (action) stream?.response.end();
        res
          .writeHead(503)
          .end(
            json
              ? JSON.stringify({ error: 'control_unavailable' })
              : '제어 기록을 확인할 수 없습니다. 중지 적용 여부를 다시 확인하세요.',
          );
        return;
      }
    }
    let account: ConsoleStatus['account'];
    try {
      account = accountStatus(state);
    } catch {
      account = { blockedReason: 'invalid_snapshot' };
    }
    const status: ConsoleStatus = {
      account,
      control: currentControl,
      mode: state.mode,
      accountLabel: state.accountLabel,
      strategyVersion: state.strategyVersion,
      strategyApproved:
        state.strategyVersion.trim().length > 0 &&
        state.strategyVersion === state.approvedStrategyVersion,
      limited: limits,
      unattended,
      supervision: limited ? (connectedNow ? 'connected' : 'disconnected') : state.supervision,
      restrictions: state.restrictions,
      liveOrders: false,
    };
    if (!json && currentControl) session.stops.set(currentControl.revision, state.strategyVersion);
    const withReports = forwardReport !== undefined && state.mode === 'paper';
    if (!started || !connectedNow) {
      res.end(json ? JSON.stringify(status) : statusPage(status, withReports, session.nonce));
      return;
    }
    const token = randomBytes(24).toString('hex');
    stream = { id: started, login: session, response: res, pulse: token, lastSeen: Date.now() };
    const policy = res.getHeader('Content-Security-Policy');
    res.setHeader(
      'Content-Security-Policy',
      `${policy}; script-src 'nonce-${token}'; connect-src 'self'`,
    );
    res.write(statusPage(status, withReports, session.nonce, token));
    const heartbeat = setInterval(() => {
      try {
        if (
          !connected(started) ||
          !limited ||
          !currentTradingSlot(limited.settings.slot, limited.control.now())
        )
          res.end();
      } catch {
        res.end();
      }
    }, 1000);
    res.once('close', () => {
      clearInterval(heartbeat);
      if (stream?.response === res) stream = undefined;
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  if (pilot && pilot.accountId === approvedAccountId)
    server.once('close', watchPilotRetention(pilot));
  function runOrders(unattended: boolean) {
    return (
      plan: Parameters<typeof runTradingOrderJob>[4],
      io: Parameters<typeof runTradingOrderJob>[5],
      riskDay?: Parameters<typeof runTradingOrderJob>[6],
    ) => {
      if (!limited) throw new Error('supervision_unavailable');
      const { control, report, settings } = limited;
      const source = { ...control, scope: structuredClone(control.scope) };
      return runTradingOrderJob(
        source,
        report,
        settings.slot,
        settings.evidence,
        structuredClone(plan),
        {
          ...io,
          supervision: unattended
            ? {
                context: limited,
                unattended: true,
                available: () => server.listening && currentConsole(true),
              }
            : { context: limited, id: stream?.id, connected },
        },
        riskDay,
      );
    };
  }
  return Object.assign(server, {
    runSupervisedOrders: runOrders(false),
    runUnattendedOrders: runOrders(true),
  });
}

if (import.meta.main) {
  try {
    if (process.stdin.isTTY)
      throw new Error('합성 검사 전용 접속 암호를 표준 입력으로 전달하세요.');
    const [option, configuration, review, adjudicationDirectory, ...extra] = process.argv.slice(2);
    if (
      (option !== undefined && (option !== '--forward' || !configuration)) ||
      (review !== undefined &&
        (review !== '--adjudication' || !adjudicationDirectory || extra.length))
    )
      throw new Error(
        '사용법: trading-console.ts [--forward 설정파일 [--adjudication 판정디렉터리]]',
      );
    const forward = configuration ? readTradingReportConfig(configuration) : undefined;
    const accountId = forward?.accountId ?? 'synthetic-1';
    const asOf = '2026-11-06T15:00:00Z';
    const observation = { accountId, asOf, status: 'success' } as const;
    const listingId = 'NASDAQ:DEMO';
    const snapshot: TradingAccountSnapshot = {
      source: 'synthetic',
      cash: { ...observation, data: { KRW: '200000', USD: '500' } },
      krwPower: { ...observation, data: [{ currency: 'KRW', cashBuyingPower: '200000' }] },
      usdPower: { ...observation, data: [{ currency: 'USD', cashBuyingPower: '400' }] },
      exchange: { ...observation, data: '1300' },
      stocks: { ...observation, data: [{ market: 'NASDAQ', symbol: 'DEMO' }] },
      holdings: {
        ...observation,
        data: [
          {
            items: [
              {
                symbol: 'DEMO',
                currency: 'USD',
                marketCountry: 'US',
                quantity: '5',
                marketValue: { amount: '100' },
              },
            ],
          },
        ],
      },
      lots: {
        ...observation,
        data: [
          { lotId: 'a', listingId, origin: 'automatic', quantity: '2', disposed: '0' },
          { lotId: 'b', listingId, origin: 'manual', quantity: '3', disposed: '0' },
        ],
      },
      approvals: { ...observation, data: [{ lotId: 'b', listingId, quantity: '1' }] },
      orders: {
        ...observation,
        data: [
          {
            orderId: 'sell',
            symbol: 'DEMO',
            currency: 'USD',
            side: 'SELL',
            status: 'PENDING',
            quantity: '0.5',
            execution: { filledQuantity: '0' },
          },
        ],
      },
      conditions: { ...observation, data: [] },
    };
    const server = await startTradingConsole({
      passphrase: readFileSync(0, 'utf8').replace(/\r?\n$/, ''),
      approvedAccountId: accountId,
      forwardReport: forward?.source,
      adjudicationDirectory,
      readStatus: () => ({
        accountId,
        account: forward ? undefined : { asOf, snapshot },
        accountLabel: forward ? '전진 모의 계좌' : '합성 계좌 A',
        mode: 'paper',
        strategyVersion: forward?.strategyVersion ?? '눌림목 스윙 v1.0',
        approvedStrategyVersion: null,
        supervision: 'not_required',
        restrictions: forward ? [] : ['전략 승인 전까지 모의 매매를 보류합니다.'],
      }),
    });
    const address = server.address();
    if (address && typeof address !== 'string') console.log(`http://127.0.0.1:${address.port}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : '운용 화면을 시작할 수 없습니다.');
    process.exitCode = 1;
  }
}
