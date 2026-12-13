import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { readBoundedUtf8 } from './read-bounded.ts';
import { laterThan, nonblankText, record, validTime } from './toss-values.ts';

function researchRequest(service: unknown) {
  switch (service) {
    case 'codex':
      return {
        service,
        prompt:
          '독립 합성 종가만 사용해 눌림목과 돌파 전략에서 상대 모멘텀 적용·제외를 비교할 가설과 다음 탐색 실험을 제안해 주세요. 평가 조건, 반증 기준, 다음 실험을 구분해 답하고, 계좌·실거래 자료 조회와 주문은 하지 마세요.',
        synthetic: { close: [100, 105, 102, 106], benchmarkClose: [100, 101, 102, 103] },
      };
    case 'search':
      return { service, query: 'SEC EDGAR Form 8-K amendments filing timestamp' };
    case 'disclosure':
      return { service, url: 'https://www.sec.gov/edgar/search/' };
    default:
      throw new Error('RESEARCH_SERVICE_INVALID');
  }
}

export async function requestResearch<T>(
  service: unknown,
  receive: (request: ReturnType<typeof researchRequest>) => T,
): Promise<Awaited<T>> {
  return await receive(researchRequest(service));
}

function readHistory(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      invalidHistory();
    const content = readBoundedUtf8(fd, 1024 * 1024);
    if (content === undefined) invalidHistory();
    return JSON.parse(content);
  } finally {
    closeSync(fd);
  }
}

type FilingRevision = { filingId: string; revisionId: string; availableAt: string };

function invalidHistory(): never {
  throw new Error('RESEARCH_HISTORY_INVALID');
}

function filingRevisions(rows: unknown[]) {
  const filings = new Map<string, FilingRevision[]>();
  for (const row of rows) {
    if (!record(row)) invalidHistory();
    const { filingId, revisionId, availableAt } = row;
    if (!nonblankText(filingId) || !nonblankText(revisionId) || !validTime(availableAt)) {
      invalidHistory();
    }
    const revisions = filings.get(filingId) ?? [];
    if (revisions.some((revision) => revision.revisionId === revisionId)) invalidHistory();
    revisions.push({ filingId, revisionId, availableAt });
    filings.set(filingId, revisions);
  }
  return filings;
}

function usedFilings(filings: Map<string, FilingRevision[]>, references: unknown[], asOf: string) {
  const seen = new Set<string>();
  return references.map((row) => {
    if (!record(row)) invalidHistory();
    const { filingId, revisionId } = row;
    if (!nonblankText(filingId) || !nonblankText(revisionId) || seen.has(filingId))
      invalidHistory();
    seen.add(filingId);
    const revisions = filings.get(filingId);
    if (!revisions) invalidHistory();
    const available = revisions.filter((revision) => !laterThan(revision.availableAt, asOf));
    const used = available.find((revision) => revision.revisionId === revisionId);
    if (
      !used ||
      available.some(
        (revision) => revision !== used && !laterThan(used.availableAt, revision.availableAt),
      )
    ) {
      invalidHistory();
    }
    return used;
  });
}

function experimentOutcome(value: unknown) {
  if (value === null) return value;
  if (!record(value)) invalidHistory();
  const { status, summary } = value;
  if (
    (status !== 'completed' && status !== 'failed' && status !== 'stopped') ||
    !nonblankText(summary)
  ) {
    invalidHistory();
  }
  return { status, summary };
}

function researchHistory(input: unknown) {
  if (!record(input) || !Array.isArray(input.disclosures) || !Array.isArray(input.experiments)) {
    invalidHistory();
  }
  const filings = filingRevisions(input.disclosures);
  const seen = new Set<string>();
  const experiments = input.experiments.map((row: unknown) => {
    if (!record(row)) invalidHistory();
    const { id, previousId, asOf, hypothesis, conditions, changeReason } = row;
    if (
      !nonblankText(id) ||
      seen.has(id) ||
      (previousId !== null && (!nonblankText(previousId) || !seen.has(previousId))) ||
      !validTime(asOf) ||
      !nonblankText(hypothesis) ||
      !nonblankText(conditions) ||
      !nonblankText(changeReason) ||
      !Array.isArray(row.filings)
    ) {
      invalidHistory();
    }
    const used = usedFilings(filings, row.filings, asOf);
    const outcome = experimentOutcome(row.outcome);
    seen.add(id);
    return { id, previousId, asOf, hypothesis, conditions, changeReason, filings: used, outcome };
  });
  return { experiments };
}

async function main([command, operand, ...extra]: string[]) {
  if (operand === undefined || extra.length || (command !== 'request' && command !== 'history')) {
    process.stderr.write(
      'Usage: trading-research.ts request codex|search|disclosure | history FILE\n',
    );
    process.exitCode = 1;
    return;
  }
  try {
    const result =
      command === 'request'
        ? await requestResearch(operand, (packet) => packet)
        : researchHistory(readHistory(operand));
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    const message =
      command === 'request'
        ? 'RESEARCH_SERVICE_INVALID'
        : 'RESEARCH_HISTORY_INVALID: Check the private JSON file and its experiment and filing references.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
