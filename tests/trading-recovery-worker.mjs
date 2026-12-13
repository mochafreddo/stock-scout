import { monitorTradingNotifications } from '../scripts/trading-notification-workflow.ts';
import { runTradingOrderJob } from '../scripts/trading-transition.ts';
import { session } from './trading-recovery-fixture.mjs';

const { directory, port, time, report, slot, evidence, sell, monitor } = JSON.parse(
  process.argv[2],
);
const { source, plan, owner } = session(directory, port, time);
if (monitor) {
  console.log(JSON.stringify(await monitorTradingNotifications(source)));
} else {
  const snapshot = source.snapshot;
  source.snapshot = () => {
    const input = snapshot();
    input.orders.data.push({
      ...sell,
      orderId: 'SELL',
      currency: 'USD',
      status: 'PENDING',
      execution: { filledQuantity: '0' },
    });
    return input;
  };
  console.log(
    JSON.stringify(await runTradingOrderJob(source, report, slot, evidence, plan, owner)),
  );
}
