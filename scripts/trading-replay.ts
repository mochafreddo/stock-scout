import { dailyBarEvidence } from './daily-bar-evidence.ts';
import {
  matchesSessionQuery,
  parseSessionInterval,
  usCalendarEndpoint,
  usDate,
  validDate,
} from './toss-sessions.ts';
import {
  compareNonnegativeDecimals,
  laterThan,
  nonblankText,
  positiveDecimal,
  record,
  validTime,
} from './toss-values.ts';
import { assessTradingDataUse } from './trading-data-access.ts';
import {
  completedTradingDays,
  evaluateTradingListing,
  selectTradingUniverse,
} from './trading-universe.ts';

type Cutoff = { date: string; asOf: string };
export type TradingReplayRequest = {
  through: string;
  cutoffs: readonly Cutoff[];
  evidence: Parameters<typeof assessTradingDataUse>[0];
  retentionDays?: number;
};
type FilingRevision = { filingId: string; revisionId: string; availableAt: string; source: string };
type ListingResults = Parameters<typeof selectTradingUniverse>[0];
type Calendar = Parameters<typeof completedTradingDays>[0];
type CandlePages = Parameters<typeof evaluateTradingListing>[3];
type Identity = Pick<
  ReturnType<typeof selectTradingUniverse>['listings'][number],
  'symbol' | 'market' | 'isinCode'
>;
type Sourced<T> = T & { source: string; availableAt: string };
type MarketObservation = Sourced<Identity> & {
  sourceTime: string;
  session: string;
  currency: string;
};
type Price = MarketObservation & { price: string };
type Quote = MarketObservation & { bid: string; ask: string };
type DailyOpen = Sourced<Identity> & { price: string; currency: string };
type Conditions = Sourced<Identity> & { buy: boolean; sell: boolean; orderableUntil: string };
type ReplayDay = {
  date: string;
  sampleUse: 'exploration' | 'untouched';
  listing?: { date: string; basis: 'point_in_time' | 'current_only'; markets: ListingResults };
  calendar?: Calendar;
  candlePages?: CandlePages;
  retryCandlePages?: CandlePages;
  firstTradingDays?: readonly (Sourced<Identity> & { date: string })[];
  etfEvidence?: Parameters<typeof evaluateTradingListing>[4];
  prices?: readonly Price[];
  quotes?: readonly Quote[];
  conditions?: readonly Conditions[];
  dailyOpens?: readonly DailyOpen[];
};
export type TradingReplayEvidence = {
  days: readonly ReplayDay[];
  coverageCalendar?: Calendar;
  disclosures?: readonly FilingRevision[];
};

function compareTime(left: string, right: string) {
  if (laterThan(left, right)) return 1;
  if (laterThan(right, left)) return -1;
  return 0;
}

function latestAt<T>(
  rows: readonly T[],
  asOf: string,
  availableAt: (row: T) => string | null,
  sourceTime = availableAt,
) {
  let latest: { row: T; from: string; available: string } | undefined;
  let tied = false;
  for (const row of rows) {
    const available = availableAt(row);
    if (!validTime(available)) return null;
    if (laterThan(available, asOf)) continue;
    const from = sourceTime(row);
    if (!validTime(from) || laterThan(from, available)) return null;
    const order = latest
      ? compareTime(from, latest.from) || compareTime(available, latest.available)
      : 1;
    if (order >= 0) {
      latest = { row, from, available };
      tied = order === 0;
    }
  }
  return latest && !tied ? latest.row : null;
}

function disclosuresAt(revisions: readonly FilingRevision[] | undefined, asOf: string) {
  if (!revisions) return { disclosures: [], complete: false };
  const known = revisions.filter(
    ({ availableAt }) => !validTime(availableAt) || !laterThan(availableAt, asOf),
  );
  const grouped = Map.groupBy(known, ({ filingId }) => filingId);
  const disclosures = [];
  let complete = true;
  for (const [filingId, group] of grouped) {
    const latest = latestAt(group, asOf, ({ availableAt }) => availableAt);
    if (
      !latest ||
      !nonblankText(filingId) ||
      group.some(({ source, revisionId }) => !nonblankText(source) || !nonblankText(revisionId)) ||
      new Set(group.map(({ revisionId }) => revisionId)).size !== group.length
    ) {
      complete = false;
      continue;
    }
    const { revisionId, availableAt, source } = latest;
    disclosures.push({ filingId, revisionId, availableAt, source });
  }
  disclosures.sort((left, right) => left.filingId.localeCompare(right.filingId));
  return { disclosures, complete };
}

function calendarAt(calendar: Calendar, asOf: string) {
  const results = calendar.filter(
    ({ source }) =>
      source.provider === 'tossinvest' &&
      source.endpoint === usCalendarEndpoint &&
      validDate(source.date),
  );
  const grouped = Map.groupBy(results, ({ source }) => source.date);
  return [...grouped.values()].flatMap((group) => {
    const result = latestAt(group, asOf, ({ retrievedAt }) => retrievedAt);
    return result ? [result] : [];
  });
}

function validHistoryPass(
  item: Identity,
  completed: ReturnType<typeof completedTradingDays>,
  asOf: string,
  pages: CandlePages,
  previous: CandlePages = [],
) {
  const windows = [completed.dates[119], completed.dates[19]];
  const seen = new Set<string>();
  return (
    pages.length === windows.length &&
    windows.every((through) => {
      const matches = pages.filter((page) => page.through === through);
      if (matches.length !== 1) return false;
      const { batch } = matches[0];
      const proof = dailyBarEvidence(
        item,
        batch,
        through,
        completed.dates,
        completed.sessions,
        'MISSING',
      );
      const { retrievedAt } = proof;
      if (
        batch.error ||
        !validTime(batch.retrievedAt) ||
        laterThan(batch.retrievedAt, asOf) ||
        proof.reason ||
        !retrievedAt ||
        previous.some(
          (p) => !p.batch.retrievedAt || !laterThan(retrievedAt, p.batch.retrievedAt),
        ) ||
        proof.excluded.size ||
        proof.omissions.some((o) => o.reason !== 'next_page') ||
        proof.providerFinality.some(
          (o) => o.completion === 'incomplete' || o.inProgress === true,
        ) ||
        (proof.olderPages !== 'no' &&
          !proof.bars.has(through === windows[0] ? completed.dates[20] : completed.dates[0]))
      )
        return false;
      for (const [d, bar] of proof.bars) {
        if (
          seen.has(d) ||
          d > through ||
          bar.currency !== 'USD' ||
          !positiveDecimal(bar.closePrice)
        )
          return false;
        seen.add(d);
      }
      return true;
    })
  );
}

function replayUniverse({ date, asOf }: Cutoff, day: ReplayDay | undefined, calendar: Calendar) {
  const listing = day?.listing;
  const current = listing?.basis === 'current_only' && day?.sampleUse === 'exploration';
  if (
    !day ||
    !listing ||
    (!current && listing.basis !== 'point_in_time') ||
    !validDate(listing.date) ||
    (current ? listing.date < date : listing.date !== date) ||
    listing.markets.some(
      ({ retrievedAt }) =>
        !validTime(retrievedAt) ||
        (!current && laterThan(retrievedAt, asOf)) ||
        usDate.format(new Date(retrievedAt)) !== listing.date,
    )
  )
    return { universe: 'unconfirmed', listings: [], completedDates: [] } as const;

  const { listings, coverage } = selectTradingUniverse(listing.markets);
  const universe = coverage.every(({ status }) => status === 'complete')
    ? current
      ? 'current_only'
      : 'point_in_time'
    : 'unconfirmed';
  const completed = completedTradingDays(calendar, asOf);
  const candidates = listings.map((item) => {
    const { symbol, market, isinCode } = item;
    const identity = { symbol, market, isinCode };
    const knownPages = (day.candlePages ?? []).filter(
      ({ batch }) =>
        (!validTime(batch.retrievedAt) || !laterThan(batch.retrievedAt, asOf)) &&
        batch.data.some((row) => row.symbol === symbol),
    );
    let candlePages: CandlePages = [];
    let pageTimeUnconfirmed = false;
    for (const group of Map.groupBy(knownPages, ({ through }) => through).values()) {
      const page = latestAt(group, asOf, ({ batch }) => batch.retrievedAt);
      if (page) candlePages.push(page);
      else pageTimeUnconfirmed = true;
    }
    const assess = (pages: CandlePages) =>
      evaluateTradingListing(item, calendar, asOf, pages, day.etfEvidence ?? [], 120, current);
    const original = assess(candlePages);
    let evaluation = original;
    let repeatedGap = false;
    const retry =
      day.retryCandlePages?.filter(({ batch }) =>
        batch.data.some((row) => row.symbol === symbol),
      ) ?? [];
    if (
      retry.length &&
      !pageTimeUnconfirmed &&
      'missingDates' in evaluation &&
      !evaluation.eligible &&
      completed.dates.length === 120 &&
      validHistoryPass(item, completed, asOf, candlePages) &&
      validHistoryPass(item, completed, asOf, retry, candlePages)
    ) {
      candlePages = retry;
      evaluation = assess(candlePages);
      repeatedGap = ['RECENT_BAR_MISSING', 'INSUFFICIENT_HISTORY'].includes(evaluation.reason);
    }
    const eligibility =
      evaluation.eligible && pageTimeUnconfirmed
        ? { ...evaluation, eligible: false, reason: 'CANDLE_TIME_UNCONFIRMED' }
        : evaluation;
    let pageFailure = candlePages.some((p) => p.batch.error !== null);
    const bars = [];
    if (evaluation.eligible && !pageTimeUnconfirmed && 'missingDates' in evaluation) {
      const missing = new Set(evaluation.missingDates);
      for (const { through, batch } of candlePages) {
        const history = dailyBarEvidence(
          item,
          batch,
          through,
          completed.dates,
          completed.sessions,
          'CANDLE_RESULT_UNAVAILABLE',
        );
        if (history.omissions.some((o) => o.reason !== 'next_page') || history.excluded.size)
          pageFailure = true;
        for (const [date, bar] of history.bars) {
          if (!missing.has(date)) bars.push({ date, ...bar, availableAt: history.retrievedAt });
        }
      }
      bars.sort((left, right) => left.date.localeCompare(right.date));
    }
    const first = atCutoff(day.firstTradingDays, identity, asOf);
    let firstTradingDay = null;
    if (first && validDate(first.date) && first.date <= date && !pageTimeUnconfirmed) {
      const conflictingPartialHistory = [original, evaluation].some(
        (pass: ReturnType<typeof evaluateTradingListing>) =>
          !pass.eligible &&
          'missingDates' in pass &&
          completed.dates.some(
            (session) => session < first.date && !pass.missingDates.includes(session),
          ),
      );
      if (conflictingPartialHistory) repeatedGap = false;
      if (!conflictingPartialHistory) firstTradingDay = first.date;
    }
    return {
      ...identity,
      historyAvailableAt: [...candlePages.map((p) => p.batch.retrievedAt), first?.availableAt]
        .filter(validTime)
        .sort(compareTime)
        .at(-1),
      ...(repeatedGap && { repeatedGap }),
      ...(pageFailure && { pageFailure }),
      securityType: item.securityType,
      firstTradingDay,
      eligibility,
      bars,
    };
  });
  return { universe, listings: candidates, completedDates: completed.dates } as const;
}

function regularInterval(date: string, result: Calendar[number] | undefined) {
  if (
    result?.status !== 'success' ||
    !matchesSessionQuery(result.source, result.data, result.status, date)
  )
    return undefined;
  const today = result.data[0].today;
  if (!record(today)) return undefined;
  if (today.regularMarket === null) return null;
  const interval = parseSessionInterval(today.regularMarket, date, 'regularMarket');
  return typeof interval === 'string' ? undefined : interval;
}

function regularSession(date: string, calendar: Calendar) {
  const result = calendar.find(({ source }) => source.date === date);
  if (!result) return null;
  const interval = regularInterval(date, result);
  if (!interval) return null;
  return { ...interval, source: 'tossinvest', availableAt: result.retrievedAt };
}

type Session = NonNullable<ReturnType<typeof regularSession>>;

function atCutoff<T extends Sourced<Identity>>(
  rows: readonly T[] | undefined,
  identity: Identity,
  asOf: string,
  sourceTime?: (row: T) => string,
) {
  const matching = (rows ?? []).filter(
    ({ symbol, market, isinCode }) =>
      symbol === identity.symbol && market === identity.market && isinCode === identity.isinCode,
  );
  const latest = latestAt(matching, asOf, ({ availableAt }) => availableAt, sourceTime);
  return latest && nonblankText(latest.source) ? latest : null;
}

function marketObservation<T extends MarketObservation>(
  rows: readonly T[] | undefined,
  identity: Identity,
  asOf: string,
  session: Session,
) {
  const latest = atCutoff(rows, identity, asOf, ({ sourceTime }) => sourceTime);
  if (
    !latest ||
    laterThan(session.startTime, latest.sourceTime) ||
    latest.session !== 'regular' ||
    latest.currency !== 'USD'
  )
    return null;
  return latest;
}

export const orderWindowSeconds = Object.freeze({ start: 15 * 60, end: 20 * 60 });

export function insideOrderWindow(asOf: string, session: Pick<Session, 'startTime' | 'endTime'>) {
  return (
    validTime(asOf) &&
    !laterThan(session.startTime, asOf, -orderWindowSeconds.start) &&
    laterThan(session.startTime, asOf, -orderWindowSeconds.end) &&
    laterThan(session.endTime, asOf)
  );
}

function marketProvenance({
  source,
  sourceTime,
  availableAt,
  session,
  currency,
}: MarketObservation) {
  return { source, sourceTime, availableAt, session, currency };
}

function replayExecution(
  day: ReplayDay,
  identity: Identity,
  asOf: string,
  session: Session | null,
) {
  if (!session) return { execution: null, priceObserved: false, reasons: [] };

  const reasons = [];
  const price = marketObservation(day.prices, identity, asOf, session);
  const quote = marketObservation(day.quotes, identity, asOf, session);
  const conditions = atCutoff(day.conditions, identity, asOf);
  const validPrice = !!price && positiveDecimal(price.price);
  const validQuote =
    !!quote &&
    positiveDecimal(quote.bid) &&
    positiveDecimal(quote.ask) &&
    compareNonnegativeDecimals(quote.bid, quote.ask) <= 0;
  const validConditions =
    !!conditions &&
    validTime(conditions.orderableUntil) &&
    laterThan(conditions.orderableUntil, asOf) &&
    conditions.buy === true &&
    conditions.sell === true;
  if (!validPrice) reasons.push('PRICE_PROVENANCE_UNCONFIRMED');
  if (!validQuote) reasons.push('QUOTE_PROVENANCE_UNCONFIRMED');
  if (!validConditions) reasons.push('TRADE_CONDITIONS_UNCONFIRMED');
  const execution =
    validPrice && validQuote && validConditions
      ? {
          price: { ...marketProvenance(price), price: price.price },
          quote: { ...marketProvenance(quote), bid: quote.bid, ask: quote.ask },
          session,
          conditions: {
            source: conditions.source,
            availableAt: conditions.availableAt,
            orderableUntil: conditions.orderableUntil,
            buy: conditions.buy,
            sell: conditions.sell,
          },
        }
      : null;
  return { execution, priceObserved: validPrice, reasons };
}

function replayFrame(
  cutoff: Cutoff,
  day: ReplayDay | undefined,
  revisions: TradingReplayEvidence['disclosures'],
) {
  const { date, asOf } = cutoff;
  const calendar = calendarAt(day?.calendar ?? [], asOf);
  const universe = replayUniverse(cutoff, day, calendar);
  const filings = disclosuresAt(revisions, asOf);
  const session = regularSession(date, calendar);
  const executionSession = session && insideOrderWindow(asOf, session) ? session : null;
  const reasons = new Set<string>();
  if (!day) reasons.add('DAY_EVIDENCE_MISSING');
  if (universe.universe === 'current_only') reasons.add('SURVIVORSHIP_BIAS');
  else if (universe.universe !== 'point_in_time') reasons.add('POINT_IN_TIME_UNIVERSE_UNCONFIRMED');
  if (!filings.complete) reasons.add('DISCLOSURE_PROVENANCE_UNCONFIRMED');
  if (!session) reasons.add('SESSION_PROVENANCE_UNCONFIRMED');
  else if (!executionSession) reasons.add('ORDER_WINDOW_UNCONFIRMED');
  if (day && day.sampleUse !== 'untouched') reasons.add('SAMPLE_NOT_INDEPENDENT');
  const listings = universe.listings.map(({ eligibility, bars, ...identity }) => {
    const {
      execution,
      priceObserved,
      reasons: executionReasons,
    } = (eligibility.eligible || identity.repeatedGap) && day
      ? replayExecution(day, identity, asOf, executionSession)
      : { execution: null, priceObserved: false, reasons: [] };
    if (eligibility.eligible) for (const reason of executionReasons) reasons.add(reason);
    if (
      !eligibility.eligible &&
      !['INELIGIBLE_TYPE', 'INELIGIBLE_ETF'].includes(eligibility.reason)
    )
      reasons.add('LISTING_ELIGIBILITY_UNCONFIRMED');
    const open =
      eligibility.eligible || identity.repeatedGap
        ? atCutoff(day?.dailyOpens, identity, asOf)
        : null;
    const dailyOpen =
      open &&
      usDate.format(new Date(open.availableAt)) === date &&
      (!session || !laterThan(session.startTime, open.availableAt)) &&
      open.currency === 'USD' &&
      positiveDecimal(open.price)
        ? {
            source: open.source,
            availableAt: open.availableAt,
            price: open.price,
            currency: open.currency,
          }
        : null;
    if (dailyOpen && !execution) reasons.add('DAILY_OPEN_ONLY');
    return {
      ...identity,
      eligibility,
      bars,
      execution,
      priceObserved,
      dailyOpen,
      executionReasons,
    };
  });
  const observed = !!session || universe.universe === 'point_in_time' || listings.length > 0;
  let coverage: 'independent' | 'exploratory' | 'missing' = 'missing';
  if (observed) coverage = reasons.size === 0 ? 'independent' : 'exploratory';
  return {
    date,
    asOf,
    coverage,
    ...(session &&
      (calendar.some((c) => laterThan(c.retrievedAt, session.startTime)) ||
        (universe.universe === 'point_in_time' &&
          day?.listing?.markets.some(
            (m) => m.retrievedAt && laterThan(m.retrievedAt, session.startTime),
          ))) && { lateOpeningInputs: true }),
    universe: universe.universe,
    completedDates: universe.completedDates,
    session,
    listings,
    disclosures: filings.disclosures,
    reasons: [...reasons],
  };
}

export type TradingReplayFrame = ReturnType<typeof replayFrame>;

function horizon(through: string, years: number, frames: TradingReplayFrame[]) {
  const year = Number(through.slice(0, 4)) - years;
  const monthDay = through.slice(4);
  const yearText = String(year).padStart(4, '0');
  const anniversary = `${yearText}${monthDay}`;
  const after =
    monthDay === '-02-29' && !validDate(anniversary) ? `${yearText}-02-28` : anniversary;
  const window = frames.filter(({ date }) => date > after && date <= through);
  const observed = window.filter(({ coverage }) => coverage !== 'missing').map(({ date }) => date);
  return {
    after,
    through,
    observed: observed.length
      ? { from: observed[0], through: observed[observed.length - 1], dates: observed }
      : null,
    independentDates: window
      .filter(({ coverage }) => coverage === 'independent')
      .map(({ date }) => date),
    exploratoryDates: window
      .filter(({ coverage }) => coverage === 'exploratory')
      .map(({ date }) => date),
    missingDates: window.filter(({ coverage }) => coverage === 'missing').map(({ date }) => date),
    unconfirmedUniverseDates: window
      .filter(({ universe }) => universe !== 'point_in_time')
      .map(({ date }) => date),
  };
}

function auditCalendar(
  calendar: Calendar,
  frames: TradingReplayFrame[],
  window: ReturnType<typeof horizon>,
) {
  const sessions = Map.groupBy(
    calendar.filter(
      (row) =>
        !validTime(row.retrievedAt) || usDate.format(new Date(row.retrievedAt)) <= window.through,
    ),
    (row) => row.source.date,
  );
  const byDate = new Map(frames.map((frame) => [frame.date, frame]));
  type Range = { from: string; through: string };
  const observedRanges: Range[] = [];
  const unconfirmedCalendarRanges: Range[] = [];
  const missingCutoffDates: string[] = [];
  const missingMarketDataDates: string[] = [];
  const executionEvidenceDates: string[] = [];
  const unconfirmedUniverseDates: string[] = [];
  let active: Range | undefined;
  let unknown: Range | undefined;
  const cursor = new Date(window.after);
  while (cursor.toISOString().slice(0, 10) < window.through) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const date = cursor.toISOString().slice(0, 10);
    const rows = sessions.get(date);
    const row = rows?.length === 1 ? rows[0] : undefined;
    const regular =
      row?.source.provider === 'tossinvest' && validTime(row.retrievedAt)
        ? regularInterval(date, row)
        : undefined;
    if (regular === undefined) {
      if (!unknown) {
        unknown = { from: date, through: date };
        unconfirmedCalendarRanges.push(unknown);
      }
      unknown.through = date;
      active = undefined;
      continue;
    }
    unknown = undefined;
    if (regular === null) continue;
    const frame = byDate.get(date);
    if (!frame) missingCutoffDates.push(date);
    if (frame?.universe !== 'point_in_time') unconfirmedUniverseDates.push(date);
    if (
      !frame?.listings.some(
        ({ priceObserved, dailyOpen }) =>
          priceObserved || (dailyOpen && !laterThan(regular.startTime, dailyOpen.availableAt)),
      )
    ) {
      missingMarketDataDates.push(date);
      active = undefined;
      continue;
    }
    if (frame.listings.some((listing) => listing.execution)) executionEvidenceDates.push(date);
    if (!active) {
      active = { from: date, through: date };
      observedRanges.push(active);
    }
    active.through = date;
  }
  return {
    observedRanges,
    missingCutoffDates,
    missingMarketDataDates,
    executionEvidenceDates,
    unconfirmedCalendarRanges,
    unconfirmedUniverseDates,
  };
}

export function replayTradingHistory(
  request: TradingReplayRequest,
  load: () => TradingReplayEvidence,
) {
  const use = assessTradingDataUse(request.evidence, { retentionDays: request.retentionDays });
  if (use.status === 'held') return { status: 'held', blockers: use.blockers } as const;
  const { through, cutoffs } = request;
  if (!validDate(through)) throw new RangeError('Invalid replay target date');
  const ordered = [...cutoffs].sort((left, right) => left.date.localeCompare(right.date));
  if (
    ordered.some(
      ({ date, asOf }, index) =>
        !validDate(date) ||
        date > through ||
        !validTime(asOf) ||
        usDate.format(new Date(asOf)) !== date ||
        date === ordered[index - 1]?.date,
    )
  )
    throw new RangeError('Invalid replay cutoff');
  const data = load();
  const days = new Map<string, ReplayDay>();
  for (const day of data.days) {
    if (days.has(day.date)) throw new RangeError('Duplicate replay evidence day');
    days.set(day.date, day);
  }
  const frames = ordered.map((cutoff) =>
    replayFrame(cutoff, days.get(cutoff.date), data.disclosures),
  );
  const fiveYears = horizon(through, 5, frames);
  const recentThreeYears = horizon(through, 3, frames);
  const calendar = data.coverageCalendar;
  return {
    status: 'replayed',
    frames,
    coverage: {
      scope: 'requested_cutoffs',
      fiveYears,
      recentThreeYears,
      calendarAudit: calendar
        ? {
            fiveYears: auditCalendar(calendar, frames, fiveYears),
            recentThreeYears: auditCalendar(calendar, frames, recentThreeYears),
          }
        : null,
    },
  } as const;
}
