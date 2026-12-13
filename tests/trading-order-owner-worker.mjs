import { runTradingOwner } from '../scripts/trading-order-owner.ts';
import { executionFixture } from './trading-execution-fixture.mjs';

const [directory, port, mode] = process.argv.slice(2);
const { plan, owner } = executionFixture(Number(port));
if (mode === 'before') owner.authorize = () => process.kill(process.pid, 'SIGKILL');
if (mode === 'late') owner.now = () => '2025-09-30T13:56:00Z';
const result = await runTradingOwner(directory, plan, owner.refresh().snapshot, owner);
console.log(JSON.stringify(result));
