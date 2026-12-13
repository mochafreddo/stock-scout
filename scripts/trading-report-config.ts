import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { privateStateDirectory } from './candidate-telegram.ts';
import { readBoundedUtf8 } from './read-bounded.ts';
import { nonblankText, record } from './toss-values.ts';
import type { TradingReportSource } from './trading-report.ts';

function invalid(): never {
  throw new Error('전진 보고서 설정을 확인할 수 없습니다.');
}

function alternative(value: unknown) {
  if (
    !record(value) ||
    typeof value.directory !== 'string' ||
    !isAbsolute(value.directory) ||
    !nonblankText(value.strategyVersion)
  )
    invalid();
  return { directory: value.directory, strategyVersion: value.strategyVersion };
}

export function readTradingReportConfig(path: string) {
  try {
    if (!privateStateDirectory(dirname(path))) invalid();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let value: unknown;
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        stat.nlink !== 1 ||
        (stat.mode & 0o777) !== 0o600
      )
        invalid();
      const text = readBoundedUtf8(fd, 16 * 1024);
      if (text === undefined) invalid();
      value = JSON.parse(text);
    } finally {
      closeSync(fd);
    }
    if (
      !record(value) ||
      !nonblankText(value.accountId) ||
      typeof value.retentionDays !== 'number' ||
      !Number.isSafeInteger(value.retentionDays) ||
      value.retentionDays <= 0 ||
      (value.comparisons !== undefined && !Array.isArray(value.comparisons)) ||
      (value.alternatives !== undefined && !Array.isArray(value.alternatives))
    )
      invalid();
    const { directory, strategyVersion } = alternative(value);
    const source: TradingReportSource = {
      directory,
      retentionDays: value.retentionDays,
      alternatives: value.alternatives?.map(alternative),
      comparisons: value.comparisons,
    };
    return { accountId: value.accountId, strategyVersion, source };
  } catch {
    invalid();
  }
}
