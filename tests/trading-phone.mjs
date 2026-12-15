import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { isIPv4 } from 'node:net';
import { createInterface } from 'node:readline/promises';
import { startTradingConsole } from '../scripts/trading-console.ts';
import { controlStatus } from '../scripts/trading-control.ts';
import { expireTradingForwardReports, readTradingForward } from '../scripts/trading-forward.ts';
import { monitorTradingControl, readTradingOwner } from '../scripts/trading-order-owner.ts';
import { prepareCancellableBuy, setupControl } from './trading-control-fixture.mjs';
import { reportPhone } from './trading-report-fixture.mjs';

export async function* phoneDrill({ run, source, requests }) {
  const state = () => controlStatus(source.scope, readTradingOwner(source.directory, source.scope));
  await run();
  assert.deepEqual(
    requests.map((r) => r.side),
    ['SELL', 'BUY'],
  );
  const { snapshot, buy } = prepareCancellableBuy(source);
  yield '긴급 중지를 누르고 취소 접수와 예약 16008센트를 확인하세요. 화면을 그대로 두고 Enter를 누르세요.';
  assert.deepEqual(state().reasons, ['emergency_stop']);
  assert.equal(state().orders[1].cancellation.status, 'accepted');
  assert.equal(state().orders[1].progress.reservedUsdCents, '16008');
  assert.equal((await run(snapshot))[0].reason, 'emergency_stop');
  const cancellation = [
    { accountId: source.scope.accountId, orderId: 'BUY', remainingPrincipal: '160' },
  ];
  assert.deepEqual(requests.slice(2), cancellation);
  snapshot.orders.data.pop();
  await monitorTradingControl(source);
  yield '중지 후 신규 주문 0건, 모의 취소 1건입니다. 열린 화면에서 수동 중지 해제 승인을 누르고 거절을 확인하세요. 운용 현황에서 다시 해제한 뒤 계좌 대조 필요와 예약 16008센트를 확인하고 Enter를 누르세요.';
  const held = state();
  assert.deepEqual(held.reasons, ['reconciliation_required']);
  assert.equal(held.orders[1].progress.reservedUsdCents, '16008');
  assert.deepEqual(
    held.history.map((row) => row.action),
    ['stop', 'resume'],
  );
  buy.status = 'CANCELED';
  buy.execution = { filledQuantity: '0', filledAmount: '0', commission: '0', tax: '0' };
  delete buy.buyHold;
  delete buy.cancellable;
  snapshot.orderDetails = [
    { ...snapshot.orders, source: { endpoint: '/api/v1/orders/BUY' }, data: buy },
  ];
  await monitorTradingControl(source);
  assert.deepEqual(state().reasons, []);
  assert.equal(state().orders[1].progress.reservedUsdCents, '0');
  assert.deepEqual(requests.slice(2), cancellation);
  yield '새로고침 후 취소 확정, 누적 체결 0주, 예약 0센트, 제한 해제와 중지·해제 승인 이력을 확인하세요. 로그아웃 후 Enter로 종료하세요.';
}

export function* reportDrill({ primary, other }) {
  yield '전진 모의 운용 보고서에서 9월 0.00%, 3분기 대안 차이 5.00%p, 9월 26일 정상 무신호와 1,000,000원을 확인하세요. 로그인 15분 뒤 상세를 새로고침해 로그인 화면을 확인하세요. 다시 로그인해 같은 상세를 열고 Enter를 누르세요.';
  for (const { directory, plan } of [primary, other]) {
    const before = readTradingForward(directory);
    assert.equal(
      expireTradingForwardReports(directory, plan, '2035-01-01T00:00:00Z'),
      plan.dates.length,
    );
    const after = readTradingForward(directory);
    assert.deepEqual(after.journal, before.journal);
    assert.deepEqual(after.observedDates, before.observedDates);
    assert.deepEqual(after.completedTrades, before.completedTrades);
  }
  yield '합성 원본을 만료했습니다. 상세를 새로고침해 열람 불가를 확인하고 목록에서도 사라졌는지 확인하세요. 로그아웃 후 Enter로 종료하세요.';
}

const phonePort = 15350;

export async function phoneBridge(
  t,
  local,
  address,
  peer,
  report,
  listenPort = phonePort,
  mode = 'control',
) {
  const port = local.address().port;
  const bridge = createServer((req, res) => {
    const host = `${address}:${req.socket.localPort}`;
    if (req.socket.remoteAddress !== peer) {
      res.writeHead(403).end();
      return;
    }
    report('HTTP 요청 도착');
    res.once('finish', () => report(`HTTP 응답 ${res.statusCode}`));
    if (req.headers.host !== host) {
      report('접속 주소 또는 포트 불일치');
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'POST' && req.headers.origin !== `http://${host}`) {
      report('요청 출처 불일치');
      res.writeHead(403).end();
      return;
    }
    const route = `${req.method} ${req.url}`;
    const shared = ['GET /', 'GET /status', 'POST /session', 'POST /logout'];
    const allowed =
      mode === 'reports'
        ? /^GET \/reports(?:\.json|\/\d{4}-\d{2}-\d{2})?$/.test(route)
        : route === 'POST /control';
    if (!shared.includes(route) && !allowed) {
      res.writeHead(404).end();
      return;
    }
    const headers = { origin: `http://127.0.0.1:${port}` };
    for (const name of ['cookie', 'content-type'])
      if (req.headers[name]) headers[name] = req.headers[name];
    const upstream = request(
      { host: '127.0.0.1', port, path: req.url, method: req.method, headers },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.destroyed) report('내부 콘솔 연결 실패');
      res.destroy();
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  bridge.on('connection', (socket) => {
    report(socket.remoteAddress === peer ? 'TCP 연결 도착' : '허용 기기 주소 불일치');
  });
  bridge.on('clientError', (error, socket) => {
    if (socket.remoteAddress === peer && !socket.destroyed) {
      const header = error.rawPacket;
      if (header?.[0] === 0x16 && header[1] === 0x03 && header[5] === 0x01) {
        report('TLS 연결 시도 감지 (HTTPS 가능성)');
      } else {
        report('HTTP 요청 해석 실패 또는 연결 중단');
      }
    }
    socket.destroy();
  });
  bridge.listen(listenPort, address);
  await once(bridge, 'listening');
  t.after(() => {
    bridge.close();
    bridge.closeAllConnections();
  });
  return `http://${address}:${bridge.address().port}`;
}

export function phoneAddress(status, peer) {
  const address = status.Self.TailscaleIPs.find(isIPv4);
  if (
    status.BackendState !== 'Running' ||
    !address ||
    !isIPv4(peer) ||
    !Object.values(status.Peer).some(
      (p) => p.Online && p.OS === 'iOS' && p.TailscaleIPs.includes(peer),
    )
  ) {
    throw new Error('Tailscale에서 연결된 iOS 기기 주소를 확인하세요.');
  }
  return address;
}

async function main() {
  const status = JSON.parse(
    execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 5000 }),
  );
  const peer = process.argv[2];
  const address = phoneAddress(status, peer);
  const passphrase = readFileSync(3, 'utf8').replace(/\r?\n$/, '');
  await using resources = new AsyncDisposableStack();
  const t = { after: (fn) => resources.defer(fn) };
  const mode = process.argv[3] ?? 'control';
  let local;
  let drill;
  if (mode === 'reports') {
    const app = await reportPhone(t, passphrase);
    local = app.server;
    drill = reportDrill(app);
  } else if (mode === 'control') {
    const fixture = await setupControl(t);
    drill = phoneDrill(fixture);
    local = resources.use(
      await startTradingConsole({
        passphrase,
        approvedAccountId: fixture.status.accountId,
        readStatus: () => fixture.status,
        control: fixture.source,
      }),
    );
  } else throw new Error('Unknown phone drill');
  const first = await drill.next();
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  t.after(() => terminal.close());
  const abort = new AbortController();
  terminal.once('SIGINT', () => abort.abort());
  terminal.once('close', () => abort.abort());
  const timer = setTimeout(() => abort.abort(), (mode === 'reports' ? 20 : 15) * 60 * 1000);
  t.after(() => clearTimeout(timer));
  const url = await phoneBridge(
    t,
    local,
    address,
    peer,
    (message) => console.log(`\n[접속] ${message}`),
    phonePort,
    mode,
  );
  console.log('아이폰 Safari에서 열고 로그인하세요.', url);
  console.log('[접속] 연결 대기 중');
  const pause = (text) => terminal.question(`${text} `, { signal: abort.signal });
  await pause(first.value);
  for await (const step of drill) await pause(step);
}

if (import.meta.main)
  main().catch((error) => {
    if (error.code === 'EADDRINUSE' && error.port === phonePort)
      console.error(`TCP ${phonePort} 포트가 사용 중입니다. 기존 실습이 실행 중인지 확인하세요.`);
    else console.error('실습이 중단됐습니다. Tailscale 연결, 임시 암호와 조작 순서를 확인하세요.');
    process.exitCode = 1;
  });
