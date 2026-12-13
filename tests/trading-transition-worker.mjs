import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import * as workflow from '../scripts/trading-transition.ts';
import { executionFixture } from './trading-execution-fixture.mjs';

const { directory, notificationChannel, report, slot, before, order, evidence } = JSON.parse(
  process.argv[2],
);
const { plan, owner } = executionFixture(
  notificationChannel.port,
  order ? '2025-09-30T13:45:05Z' : undefined,
);
const source = {
  directory,
  scope: plan.scope,
  notificationChannel,
  now: owner.now,
  snapshot: () => owner.refresh().snapshot,
  cancel: () => {
    throw new Error('unexpected cancellation');
  },
};
if (before) {
  if (order) owner.authorize = () => process.kill(process.pid, 'SIGKILL');
  else {
    http.request = () => process.kill(process.pid, 'SIGKILL');
    syncBuiltinESMExports();
  }
}
const result = order
  ? await workflow.runTradingOrderJob(source, report, slot, evidence, plan, owner)
  : await workflow.runTradingReportJob(source, report, slot);
console.log(JSON.stringify(result));
