import { cancelStoppedTradingBuys } from '../scripts/trading-order-owner.ts';

export function cancel({ directory, scope, snapshot, port }, reason) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback port');
  return cancelStoppedTradingBuys(directory, scope, snapshot, {
    now: () => '2025-09-30T20:15:00Z',
    stopReason: () => reason,
    async cancel(request) {
      const response = await fetch(`http://127.0.0.1:${port}/cancel`, {
        method: 'POST',
        body: JSON.stringify(request),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      return response.json();
    },
  });
}

if (import.meta.main) {
  process.once('message', async (input) => {
    try {
      await cancel(input, 'emergency_stop');
      process.send('done');
    } catch (error) {
      process.send(error.errcode === 5 ? 'busy' : 'failed');
    }
    process.disconnect();
  });
}
