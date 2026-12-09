import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { enrichEarnings } from './candidate-earnings.ts';
import { record } from './toss-values.ts';

type Report = Awaited<ReturnType<typeof enrichEarnings>> & { reason?: string };
type Outcome = 'accepted' | 'rejected' | 'unknown';

export function privateStateDirectory(directory: string) {
  if (!isAbsolute(directory) || realpathSync(directory) !== directory) return false;
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
    return false;
  for (let parent = directory; ; parent = dirname(parent)) {
    if (
      existsSync(join(parent, '.git')) ||
      (existsSync(join(parent, 'HEAD')) &&
        (existsSync(join(parent, 'objects')) || existsSync(join(parent, 'commondir'))))
    )
      return false;
    if (parent === dirname(parent)) return true;
  }
}

function previousOutcome(path: string): Outcome {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > 16 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.nlink !== 1
    )
      return 'unknown';
    const value = readFileSync(fd, 'utf8');
    return value === 'accepted' || value === 'rejected' ? value : 'unknown';
  } finally {
    closeSync(fd);
  }
}

function short(value: string, limit: number) {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function message(report: Report) {
  const lines = [`주봉 후보 · ${report.tradeDate}`, `보고 기준 ${short(report.reportAt, 80)}`];
  if (report.status === 'deferred') {
    lines.push(`회차 평가 보류 · ${short(report.reason ?? '미확인', 120)}`);
    return lines.join('\n');
  }
  lines.push(
    `순위 자료 ${report.rankingUsableCount}/20행 사용 가능`,
    `순위 집계 ${short(report.rankedAt ?? '미확인', 80)}`,
    `뉴욕 주봉 마감 거래일 ${report.weeks.map((week) => week.at(-1)).join(' · ')}`,
    `실적 확인 구간 종료 ${short(report.nextRegularClose ?? '미확인', 80)}`,
  );
  const partialCoverage =
    report.held.length > 0 ||
    report.rankingOmissions.some(({ reason }) => reason !== 'ranked_at_missing');
  if (partialCoverage) {
    lines.push(
      `일부 평가 보류 · 평가 ${report.evaluatedCount}종목, 보류 ${report.held.length}종목`,
    );
  }
  if (!report.candidates.length) {
    lines.push(partialCoverage ? '평가 완료 범위에서 통과 종목 없음' : '통과 종목 없음');
  }
  if (report.candleCoverage.length) {
    lines.push('판단 대상 3주 일봉 확보');
    for (const { symbol, secured, required, olderPages } of report.candleCoverage) {
      const page = { yes: '있음', no: '없음', unknown: '미확인' }[olderPages];
      lines.push(`${short(symbol, 24)} ${secured}/${required} · 과거 페이지 ${page}`);
    }
  }
  const sources: string[] = [];
  for (const candidate of report.candidates) {
    const { earnings } = candidate;
    const symbol = short(candidate.symbol, 80);
    lines.push(
      '',
      `${candidate.rank}위 ${symbol} · ${short(candidate.name, 100)}`,
      `주봉 수정 종가 2회 연속 상승 · ${candidate.closes.join(' → ')} ${short(candidate.currency, 16)}`,
      `일봉 조회 ${short(candidate.retrievedAt, 80)}`,
    );
    const label = { inside: '구간 내 확인', outside: '구간 밖 확인', unknown: '미확인' }[
      earnings.status
    ];
    lines.push(
      `실적 발표 ${label}${earnings.when ? ` · ${short(earnings.when, 100)}` : ''} · ${short(earnings.reason, 120)}`,
    );
    for (const url of earnings.sources) sources.push(`${symbol} 근거 ${url}`);
  }
  let text = lines.join('\n');
  let omitted = 0;
  for (const source of sources) {
    if (text.length + source.length + 1 <= 4070) text += `\n${source}`;
    else omitted++;
  }
  if (omitted) text += `\n길이 제한으로 근거 링크 ${omitted}개 생략`;
  return text;
}

export async function sendTelegram(
  token: string,
  chat: string,
  text: string,
  filename?: string,
): Promise<Outcome> {
  try {
    let payload: Response;
    if (filename) {
      const form = new FormData();
      form.set('chat_id', chat);
      form.set('document', new Blob([text], { type: 'text/plain;charset=utf-8' }), filename);
      payload = new Response(form);
    } else {
      payload = Response.json({ chat_id: chat, text, link_preview_options: { is_disabled: true } });
    }
    // Fetch can replay a buffered POST after HTTP 421. A one-shot stream forbids that retry.
    const options = {
      method: 'POST',
      redirect: 'error' as const,
      duplex: 'half' as const,
      signal: AbortSignal.timeout(15_000),
      headers: payload.headers,
      body: payload.body,
    };
    const response = await fetch(
      `https://api.telegram.org/bot${token}/${filename ? 'sendDocument' : 'sendMessage'}`,
      options,
    );
    const body: unknown = await response.json();
    if (
      record(body) &&
      body.ok === false &&
      Number.isInteger(body.error_code) &&
      typeof body.description === 'string'
    )
      return 'rejected';
    if (
      response.ok &&
      record(body) &&
      body.ok === true &&
      record(body.result) &&
      Number.isSafeInteger(body.result.message_id) &&
      record(body.result.chat) &&
      body.result.chat.type === 'private' &&
      body.result.chat.id === Number(chat)
    )
      return 'accepted';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export function telegramConfig() {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = process.env;
  if (
    token &&
    /^\d+:[A-Za-z0-9_-]+$/.test(token) &&
    chat &&
    /^[1-9]\d*$/.test(chat) &&
    Number.isSafeInteger(Number(chat))
  )
    return { token, chat };
}

export async function sendCandidateReport(report: Report) {
  if (report.status === 'closed') return { status: 'skipped', reason: 'MARKET_CLOSED' };
  const config = telegramConfig();
  const directory = process.env.STOCK_SCOUT_ALERT_STATE_DIR;
  if (!config || !directory) return { status: 'error', reason: 'TELEGRAM_CONFIG' };
  const { token, chat } = config;
  const text = message(report);
  try {
    if (!privateStateDirectory(directory))
      return { status: 'error', reason: 'ALERT_STATE_UNAVAILABLE' };
    const path = join(directory, `${report.tradeDate}.attempt`);
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (error) {
      if (record(error) && error.code === 'EEXIST')
        return { status: previousOutcome(path), previouslyAttempted: true };
      throw error;
    }
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const parent = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      fsyncSync(parent);
      const outcome = await sendTelegram(token, chat, text);
      if (outcome !== 'unknown') {
        const result = `${path}.pending`;
        writeFileSync(result, outcome, { flag: 'wx', mode: 0o600, flush: true });
        renameSync(result, path);
        fsyncSync(parent);
      }
      return { status: outcome };
    } finally {
      closeSync(parent);
    }
  } catch {
    return { status: 'unknown', reason: 'ALERT_STATE_UNAVAILABLE' };
  }
}
