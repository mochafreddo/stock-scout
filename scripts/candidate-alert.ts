import { enrichEarnings } from './candidate-earnings.ts';
import { candidateReport } from './candidate-report.ts';
import { validTime } from './toss-values.ts';

const args = process.argv.slice(2);
const at = args.length === 0 ? new Date().toISOString() : args[1];
if ((args.length !== 0 && (args.length !== 2 || args[0] !== '--at')) || !validTime(at)) {
  console.log(JSON.stringify({ status: 'error', reason: 'INPUT_INVALID' }));
  process.exitCode = 1;
} else {
  const report = await enrichEarnings(candidateReport(at));
  console.log(JSON.stringify(report));
  process.exitCode =
    report.status === 'deferred' || report.held.length || report.rankingOmissions.length ? 2 : 0;
}
