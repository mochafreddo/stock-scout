import { setTimeout as delay } from 'node:timers/promises';
import { budgetExhausted, type candidateReport } from './candidate-report.ts';
import { validDate } from './toss-sessions.ts';
import { laterThan, record, validTime } from './toss-values.ts';

type EarningsWindow = { reportAt: string; tradeDate: string; nextRegularClose: string | null };
type Candidate = { symbol: string; market: string };
type Earnings = {
  status: 'inside' | 'outside' | 'unknown';
  reason: string;
  when: string | null;
  sources: string[];
  coverage: string;
};
const coverage =
  'SEC recent 8-K/6-K current reports and amendments, including Exhibit 99; 45 days, at most 8 filings; supported English issuer announcements';
const indexUrl = 'https://www.sec.gov/files/company_tickers_exchange.json';
const unknown = (reason: string, sources: string[] = [], when: string | null = null): Earnings => ({
  status: 'unknown',
  reason,
  when,
  sources,
  coverage,
});

function issuerIndex(index: unknown, listing: Candidate) {
  if (!record(index) || !Array.isArray(index.fields) || !Array.isArray(index.data)) return;
  const fields = index.fields;
  const [ticker, exchange, cik] = ['ticker', 'exchange', 'cik'].map((field) =>
    fields.indexOf(field),
  );
  if ([ticker, exchange, cik].includes(-1)) return;
  const matches = index.data.filter(
    (row) =>
      Array.isArray(row) &&
      row[ticker] === listing.symbol &&
      String(row[exchange]).toUpperCase() === listing.market,
  );
  const key = matches[0]?.[cik];
  if (matches.length === 1 && Number.isSafeInteger(key) && key > 0 && key < 1e10)
    return String(key);
}

const exhausted = new Error(budgetExhausted);

function secReader(agent: string, remaining: () => number) {
  let lastStart = 0;
  return async (url: string) => {
    const wait = Math.max(0, 125 - (Date.now() - lastStart));
    if (wait >= remaining()) throw exhausted;
    await delay(wait);
    const timeout = Math.min(8000, remaining());
    if (timeout <= 0) throw exhausted;
    lastStart = Date.now();
    const response = await fetch(url, {
      headers: { 'User-Agent': agent },
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok || !response.body) throw new Error('SEC source unavailable');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) throw new Error('SEC source exceeds limit');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  };
}

const months =
  'January February March April May June July August September October November December'.split(
    ' ',
  );
const nyTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
const period = '(?:first|second|third|fourth) quarter (?:19|20)\\d\\d';
const dateText =
  '(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),? )?([A-Za-z]+) (\\d{1,2}), (\\d{4})';
const precise = new RegExp(
  '^at (\\d{1,2}):(\\d{2}) ([ap])\\.?m\\.? Eastern Time on ' + dateText + '\\.?$',
  'i',
);
const dayOnly = new RegExp('^on ' + dateText + '\\.?$', 'i');
const qualifiedRelease = new RegExp(
  '\\b(?:release(?: date| schedule| timing)?|announcement(?: date)?|(?:the|this|that) (?:schedule|timing|date)) ' +
    '(?:is|was|remains|has been|will be|may be|will occur) (?:now |subsequently )?' +
    '(?:subject to|contingent (?:on|upon)|conditional on|pending|only if|tentative|unconfirmed|no longer valid|postponed|rescheduled|cancell?ed|delayed|withdrawn)\\b',
  'i',
);

function releaseTime(text: string) {
  const match = precise.exec(text);
  const parts = match ?? dayOnly.exec(text);
  if (!parts) return;
  const [month, day, year] = parts.slice(-3);
  const date = [
    year,
    String(months.findIndex((m) => m.toLowerCase() === month.toLowerCase()) + 1).padStart(2, '0'),
    day.padStart(2, '0'),
  ].join('-');
  if (!validDate(date)) return;
  const weekday = parts[0].match(
    /\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i,
  )?.[0];
  if (
    weekday &&
    new Date(date + 'T00:00:00Z').toUTCString().slice(0, 3).toLowerCase() !==
      weekday.slice(0, 3).toLowerCase()
  )
    return;
  if (!match) return date;
  const [, hour, minute, ampm] = match;
  if (Number(hour) < 1 || Number(hour) > 12 || Number(minute) > 59) return;
  const local =
    date +
    'T' +
    String((Number(hour) % 12) + (ampm.toLowerCase() === 'p' ? 12 : 0)).padStart(2, '0') +
    ':' +
    minute +
    ':00';
  const instants = ['-04:00', '-05:00']
    .map((zone) => local + zone)
    .filter((instant) => nyTime.format(new Date(instant)).replace(' ', 'T') === local);
  if (instants.length === 1) return instants[0];
}

type Notice = {
  when: string | null;
  previous?: string;
  withdrawn?: string;
  period: string;
  source: string;
  accepted: string;
};
function announcements(raw: string, base: string, name: string, accepted: string) {
  const found: Notice[] = [];
  let readable = false;
  const actor = name.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  const release = new RegExp(
    '^' +
      actor +
      '(?: issued a news release announcing that it| announced that it)? will (not |no longer )?release its (' +
      period +
      ') financial results ',
    'i',
  );
  const change = new RegExp(
    '^' + actor + ' has rescheduled the release of its (' + period + ') financial results from ',
    'i',
  );
  for (const doc of raw.matchAll(/<DOCUMENT>([\s\S]*?)<\/DOCUMENT>/gi)) {
    const type = /^<TYPE>([^\r\n<]+)/im.exec(doc[1])?.[1].trim();
    const file = /^<FILENAME>([a-z0-9][\w.-]*\.(?:html?|txt))\s*$/im.exec(doc[1])?.[1];
    if (!/^(?:[68]-K(?:\/A)?|EX-99(?:\.\d+)?)$/i.test(type ?? '')) continue;
    const html = /<TEXT>([\s\S]*?)<\/TEXT>/i.exec(doc[1])?.[1];
    if (!file || !html) return;
    readable = true;
    const blocks = html
      .replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .split(/<\/(?:p|div|h[1-6]|li|tr)\s*>/i)
      .map((part) =>
        part
          .replace(/<[^>]*>/g, ' ')
          .replace(/&nbsp;|&#160;|&#xA0;/gi, ' ')
          .replace(/&amp;/gi, '&')
          .replace(/\s+/g, ' ')
          .trim()
          .replace(
            /\. The conference call begins at \d{1,2}:\d{2} [ap]\.?m\.? Eastern Time\.$/i,
            '.',
          ),
      );
    for (const block of blocks) {
      const releaseMatch = release.exec(block);
      const changeMatch = change.exec(block);
      const match = releaseMatch ?? changeMatch;
      if (!match) continue;
      const tail = block.slice(match[0].length);
      let when: string | undefined;
      let previous: string | undefined;
      if (changeMatch) {
        const split = tail.indexOf(' to ');
        if (split >= 0) {
          previous = releaseTime('at ' + tail.slice(0, split));
          if (previous) when = releaseTime('at ' + tail.slice(split + 4));
        }
      } else {
        when = releaseTime(tail);
      }
      found.push({
        when: releaseMatch?.[1] ? null : (when ?? null),
        withdrawn: releaseMatch?.[1] ? when : undefined,
        previous,
        period: (releaseMatch ? releaseMatch[2] : match[1]).toLowerCase(),
        source: base + file,
        accepted,
      });
    }
    const unmatched = blocks
      .map((block) => block.replace(release, ' ').replace(change, ' '))
      .join(' ');
    if (
      /\b(?:will|plans? to|expects? to) (?:publish|release|report|announce)\b[^.;!?]{0,100}\b(?:results|earnings)\b/i.test(
        unmatched,
      )
    )
      found.push({ when: null, period: '', source: base + file, accepted });
    if (
      blocks.some((block) =>
        /^(?:if |unless |subject to |contingent on |conditional on |pending (?:approval|completion|confirmation))/i.test(
          block,
        ),
      ) ||
      /\b(?:this|that|previously announced) (?:date|schedule|timing)\b/i.test(unmatched) ||
      qualifiedRelease.test(unmatched) ||
      /\b(?:postponed|rescheduled|cancell?ed|delayed|withdrew) (?:the|its|this|that) (?:scheduled )?release\b/i.test(
        unmatched,
      ) ||
      /\b(?:postpon\w*|reschedul\w*|cancel\w*|delay\w*)\b.{0,120}\b(?:financial results|earnings release)\b|\b(?:financial results|earnings release)\b.{0,100}\b(?:postpon\w*|reschedul\w*|cancel\w*)\b/i.test(
        unmatched,
      )
    )
      found.push({ when: null, period: '', source: base + file, accepted });
  }
  return readable ? found : undefined;
}

async function checkListing(
  listing: Candidate,
  index: unknown,
  report: EarningsWindow,
  get: ReturnType<typeof secReader>,
): Promise<Earnings> {
  const cik = issuerIndex(index, listing);
  if (!cik) return unknown('ISSUER_IDENTITY_UNCONFIRMED');
  const identity = 'https://data.sec.gov/submissions/CIK' + cik.padStart(10, '0') + '.json';
  const info: unknown = JSON.parse(await get(identity));
  if (
    !record(info) ||
    info.cik !== cik.padStart(10, '0') ||
    !Array.isArray(info.tickers) ||
    !Array.isArray(info.exchanges) ||
    typeof info.name !== 'string' ||
    !info.name.trim()
  )
    return unknown('ISSUER_IDENTITY_UNCONFIRMED', [identity]);
  const exchanges = info.exchanges;
  if (
    !info.tickers.some(
      (ticker, i) =>
        ticker === listing.symbol && String(exchanges[i]).toUpperCase() === listing.market,
    )
  )
    return unknown('ISSUER_IDENTITY_UNCONFIRMED', [identity]);
  const recent = record(info.filings) && info.filings.recent;
  if (
    !record(recent) ||
    !Array.isArray(recent.form) ||
    !Array.isArray(recent.acceptanceDateTime) ||
    !Array.isArray(recent.accessionNumber)
  )
    return unknown('SEC_FILING_COVERAGE_INCOMPLETE', [identity]);
  const notices: Notice[] = [];
  let filings = 0;
  for (const [i, form] of recent.form.entries()) {
    if (!['8-K', '6-K', '8-K/A', '6-K/A'].includes(form)) continue;
    const accepted = recent.acceptanceDateTime[i];
    const accession = recent.accessionNumber[i];
    if (
      !validTime(accepted) ||
      typeof accession !== 'string' ||
      !/^\d{10}-\d{2}-\d{6}$/.test(accession)
    )
      return unknown('SEC_FILING_COVERAGE_INCOMPLETE', [identity]);
    if (
      laterThan(accepted, report.reportAt) ||
      Date.parse(report.reportAt) - Date.parse(accepted) > 45 * 86400000
    )
      continue;
    if (++filings > 8) return unknown('SEC_FILING_COVERAGE_INCOMPLETE', [identity]);
    const base =
      'https://www.sec.gov/Archives/edgar/data/' + cik + '/' + accession.replaceAll('-', '') + '/';
    const raw = await get(base + accession + '.txt');
    const items = announcements(raw, base, info.name, accepted);
    if (!items) return unknown('SEC_FILING_COVERAGE_INCOMPLETE', [base + accession + '.txt']);
    notices.push(...items);
  }
  if (!notices.length) return unknown('NO_SUPPORTED_ISSUER_ANNOUNCEMENT', [identity]);
  const sources = [...new Set(notices.map((n) => n.source))];
  function withdraws(n: Notice, prior: Notice) {
    return (
      n.withdrawn &&
      prior.when &&
      n.period === prior.period &&
      laterThan(n.accepted, prior.accepted) &&
      (n.withdrawn === prior.when || n.withdrawn === prior.when.slice(0, 10))
    );
  }
  const current = notices.filter(
    (notice) =>
      !notice.withdrawn &&
      !notices.some(
        (n) =>
          withdraws(n, notice) ||
          (n.previous &&
            n.previous === notice.when &&
            n.period === notice.period &&
            laterThan(n.accepted, notice.accepted)),
      ),
  );
  const unresolvedWithdrawal = notices.some(
    (n) =>
      n.withdrawn &&
      notices.some((prior) => withdraws(n, prior)) &&
      !current.some((active) => active.when && active.period === n.period),
  );
  const event = current[0];
  if (!event?.when || unresolvedWithdrawal || current.some((n) => !n.when))
    return unknown('RELEASE_TIMING_UNCONFIRMED', sources);
  if (current.some((n) => n.period !== event.period || n.when !== event.when))
    return unknown('CONFLICTING_ANNOUNCEMENTS', sources);
  if (!report.nextRegularClose) return unknown('MARKET_WINDOW_UNKNOWN', sources, event.when);
  if (event.when.slice(0, 10) < report.tradeDate)
    return unknown('NO_UPCOMING_RELEASE_CONFIRMED', sources, event.when);
  if (validDate(event.when)) {
    const first = event.when + 'T00:00:00+14:00';
    const nextDate = new Date(Date.parse(event.when + 'T00:00:00Z') + 86400000)
      .toISOString()
      .slice(0, 10);
    const endExclusive = nextDate + 'T00:00:00-12:00';
    if (!laterThan(endExclusive, report.reportAt) || laterThan(first, report.nextRegularClose))
      return {
        status: 'outside',
        reason: 'ISSUER_RELEASE_CONFIRMED',
        when: event.when,
        sources,
        coverage,
      };
    if (!laterThan(report.reportAt, first) && !laterThan(endExclusive, report.nextRegularClose))
      return {
        status: 'inside',
        reason: 'ISSUER_RELEASE_CONFIRMED',
        when: event.when,
        sources,
        coverage,
      };
    return unknown('DATE_STRADDLES_WINDOW', sources, event.when);
  }
  const inside =
    !laterThan(report.reportAt, event.when) && !laterThan(event.when, report.nextRegularClose);
  return {
    status: inside ? 'inside' : 'outside',
    reason: 'ISSUER_RELEASE_CONFIRMED',
    when: event.when,
    sources,
    coverage,
  };
}

export async function listingEarnings<T extends Candidate>(
  report: EarningsWindow,
  listings: T[],
  remaining = () => Infinity,
) {
  const agent = process.env.STOCK_SCOUT_SEC_USER_AGENT?.trim();
  const get = secReader(agent ?? '', remaining);
  const candidates = [];
  let index: unknown;
  let indexError = 'SEC_SOURCE_UNAVAILABLE';
  const failure = (error: unknown) =>
    error === exhausted || remaining() <= 0 ? budgetExhausted : 'SEC_SOURCE_UNAVAILABLE';
  if (agent && listings.length) {
    try {
      index = JSON.parse(await get(indexUrl));
    } catch (error) {
      indexError = failure(error);
    }
  }
  for (const candidate of listings) {
    let earnings: Earnings;
    if (!agent) earnings = unknown('SEC_CONTACT_UNCONFIGURED');
    else if (remaining() <= 0) earnings = unknown(budgetExhausted);
    else if (!index)
      earnings = unknown(indexError, indexError === budgetExhausted ? [] : [indexUrl]);
    else {
      try {
        earnings = await checkListing(candidate, index, report, get);
      } catch (error) {
        earnings = unknown(failure(error));
      }
    }
    candidates.push({ ...candidate, earnings });
  }
  return candidates;
}

export async function enrichEarnings(report: ReturnType<typeof candidateReport>) {
  return { ...report, candidates: await listingEarnings(report, report.candidates) };
}
