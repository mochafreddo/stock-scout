import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startTradingConsole } from '../scripts/trading-console.ts';

export async function openConsole(t, readStatus, pilotReport) {
  const passphrase = randomBytes(24).toString('hex');
  const state = {
    accountId: 'private-account-1',
    accountLabel: '모의 계좌 A',
    mode: 'paper',
    strategyVersion: 'swing-v7',
    approvedStrategyVersion: 'swing-v7',
    supervision: 'not_required',
    restrictions: ['추가 매수 중지'],
  };
  const server = await startTradingConsole({
    passphrase,
    pilotReport,
    approvedAccountId: state.accountId,
    readStatus: readStatus ?? (() => state),
  });
  t.after(() => server[Symbol.asyncDispose]());
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  const get = (path, cookie = '') => fetch(origin + path, { headers: { cookie } });
  const post = (path, password, source = origin, cookie = '') =>
    fetch(origin + path, {
      method: 'POST',
      redirect: 'manual',
      headers: { origin: source, cookie },
      body: new URLSearchParams({ password }),
    });
  return { origin, get, post, state, passphrase };
}
