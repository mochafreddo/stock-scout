import { createHash } from 'node:crypto';
import { parseSessionInterval, usDate, validDate } from './toss-sessions.ts';
import { laterThan, positiveDecimal, validTime } from './toss-values.ts';
import { prepareTradingSample, type StudyRow, studyAccount } from './trading-comparison.ts';
import { assessTradingDataUse } from './trading-data-access.ts';
import { type GapRow, inspectTradingBars } from './trading-gaps.ts';
import { allocatePortfolio, tradingFeeCents, usdCentsPerMicroshare } from './trading-portfolio.ts';
import { insideOrderWindow } from './trading-replay.ts';
import { exceedsPriceMove, turnover20 } from './trading-strategy.ts';
import { selectTradingUniverse } from './trading-universe.ts';

type Evidence = Parameters<typeof assessTradingDataUse>[0];

const quotas = { NYSE: 34, NASDAQ: 33, AMEX: 33 };
type Identity = { market: string; symbol: string; isinCode: string | null };
type Member = Identity & { band: 'low' | 'middle' | 'high' | 'unknown' };

export function selectTradingPilot(
  markets: Parameters<typeof selectTradingUniverse>[0],
  dates: readonly string[],
  read: (listing: Readonly<Identity>) => GapRow['first'],
  evidence: Evidence,
) {
  requireDataUse(evidence);
  const { listings, coverage } = selectTradingUniverse(markets);
  if (
    coverage.some((m) => m.status !== 'complete') ||
    dates.length !== 20 ||
    dates.some((d, i) => !validDate(d) || (i > 0 && dates[i - 1] <= d))
  )
    throw new RangeError('Incomplete pilot universe or dates');
  dates = [...dates];
  const through = dates[0];
  const pools = Object.entries(quotas).map(([market, count]) => {
    const pool = listings
      .filter((l) => l.market === market && l.reason === 'COMMON_SHARE')
      .map(({ symbol, isinCode }) => {
        const key = createHash('sha256')
          .update(JSON.stringify([through, market, symbol, isinCode]))
          .digest('hex');
        return { key, identity: { market, symbol, isinCode } };
      })
      .sort((a, b) => a.key.localeCompare(b.key))
      .slice(0, count * 2);
    if (pool.length !== count * 2) throw new RangeError('Insufficient pilot candidates');
    return pool;
  });
  const rows: Member[] = [];
  for (const pool of pools) {
    const groups: Record<Member['band'], Identity[]> = {
      unknown: [],
      low: [],
      middle: [],
      high: [],
    };
    const ranked = [];
    for (const { identity } of pool) {
      const data = read({ ...identity });
      if ('error' in data) throw new RangeError('Pilot history unavailable');
      const check = inspectTradingBars(dates, data);
      if (check.missing.length) groups.unknown.push(identity);
      else if (check.reason === 'complete') ranked.push({ identity, value: turnover20(data.bars) });
      else throw new RangeError('Invalid pilot observations');
    }
    ranked.sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
    for (const [i, { identity }] of ranked.entries()) {
      const band = i * 3 < ranked.length ? 'low' : i * 3 < 2 * ranked.length ? 'middle' : 'high';
      groups[band].push(identity);
    }
    const ordered = (['unknown', 'low', 'middle', 'high'] as const).flatMap((band) =>
      groups[band].map((identity) => ({ ...identity, band })),
    );
    for (let i = 0; i < ordered.length; i += 2) rows.push(Object.freeze(ordered[i]));
  }
  return Object.freeze({ through, rows: Object.freeze(rows) });
}

type PilotRow = Identity &
  StudyRow & {
    price?: {
      currency: string;
      price: string;
      sourceTime: string;
      availableAt: string;
      session?: string;
    };
    tradable?: boolean;
    listingStatus?: 'active' | 'suspended' | 'delisted';
  };
type PilotInput = {
  evidence: Evidence;
  markets: string[];
  sample: ReturnType<typeof selectTradingPilot>;
  dates: string[];
  rows: PilotRow[];
  asOf: string;
  session: { startTime: string; endTime: string };
};

export function runTradingPilotDay({
  markets,
  evidence,
  sample,
  dates,
  rows,
  asOf,
  session,
}: PilotInput) {
  requireDataUse(evidence);
  if (!validTime(asOf)) throw new RangeError('Invalid observation time');
  const date = usDate.format(new Date(asOf));
  const interval = parseSessionInterval(session, date, 'regularMarket');
  if (
    typeof interval === 'string' ||
    !insideOrderWindow(asOf, interval) ||
    dates[0] >= date ||
    sample.through > dates[0]
  )
    throw new RangeError('Outside pilot window');
  const members = new Map(sample.rows.map((m) => [m.symbol, m]));
  if (
    members.size !== 100 ||
    sample.rows.length !== 100 ||
    Object.entries(quotas).some(
      ([market, n]) => sample.rows.filter((m) => m.market === market).length !== n,
    ) ||
    rows.some((r) => {
      const m = members.get(r.symbol);
      return !m || m.market !== r.market || m.isinCode !== r.isinCode;
    })
  )
    throw new RangeError('Pilot membership changed');
  const inactive = new Set<string>();
  const restrictions = [];
  for (const row of rows) {
    const listingId = [row.market, row.symbol].join(':');
    if (row.listingStatus === 'suspended' || row.listingStatus === 'delisted') {
      inactive.add(row.symbol);
      restrictions.push({ listingId, reason: row.listingStatus });
    } else if (row.tradable === false) restrictions.push({ listingId, reason: 'untradable' });
  }
  const prepared = prepareTradingSample({ dates, rows, markets }, inactive);
  if (prepared.status !== 'ready') throw new RangeError('Invalid pilot observations');
  const observations = new Map(rows.map((row, i) => [prepared.ids[i], row]));
  const closes = new Map(prepared.features.map((f) => [f.listingId, f.latest]));
  const scenarios = prepared.scenarios.map(({ policy, strategy, signals, rankHeld, noSignal }) => {
    const account = studyAccount([], 0);
    const { allocations, excluded } = allocatePortfolio(account, signals, BigInt(strategy.feeBps));
    const held = [];
    const executable: ((typeof allocations)[number] & { price: string })[] = [];
    for (const allocation of allocations) {
      const { listingId } = allocation;
      const row = observations.get(listingId);
      const close = closes.get(listingId);
      if (!row || close === undefined) throw new Error('Allocation outside pilot features');
      const quote = pilotPrice(row, asOf, close, strategy.maxPriceMoveBps);
      if ('reason' in quote) held.push({ ...allocation, reason: quote.reason });
      else executable.push({ ...allocation, price: quote.price });
    }
    executable.sort((a, b) => Number(b.amountUsdCents - a.amountUsdCents));
    function execute(slippage: number, largestBps: bigint) {
      let cashUsdCents = account.cashUsdCents;
      const fills = [];
      for (const [index, { listingId, amountUsdCents, price }] of executable.entries()) {
        const { numerator, denominator } = usdCentsPerMicroshare(price, slippage);
        const amount = index === 0 ? (amountUsdCents * largestBps) / 10000n : amountUsdCents;
        const quantityMicros = (amount * denominator) / numerator;
        if (!quantityMicros) continue;
        const feeUsdCents = tradingFeeCents(amount, BigInt(strategy.feeBps));
        cashUsdCents -= amount + feeUsdCents;
        fills.push({ listingId, quantityMicros, amountUsdCents: amount, feeUsdCents });
      }
      return { cashUsdCents, fills };
    }
    return {
      policy,
      rule: strategy.rule,
      momentum: strategy.relativeMomentum,
      signals: signals.length,
      rankHeld,
      noSignal,
      allocations,
      held,
      excluded,
      paths: {
        base: execute(10, 10000n),
        adverse: execute(30, 10000n),
        partial: execute(10, 5000n),
        missed: execute(10, 0n),
      },
    };
  });
  return {
    date,
    asOf,
    limitations: [
      'approximate_price',
      'orderbook_unverified',
      'session_and_orderability_not_guaranteed',
    ],
    independent: false,
    liveEligible: false,
    restrictions,
    coverage: { ...prepared.coverage, inactive: inactive.size },
    scenarios,
  };
}
function requireDataUse(evidence: Evidence) {
  if (assessTradingDataUse(evidence).status !== 'eligible')
    throw new RangeError('Pilot data use unconfirmed');
}

function pilotPrice({ tradable, price }: PilotRow, asOf: string, close: bigint, maxMove: number) {
  if (tradable === false) return { reason: 'untradable' };
  if (!price) return { reason: 'missing' };
  if (price.session !== undefined && price.session !== 'unknown' && price.session !== 'regular')
    return { reason: 'outside_session' };
  if (
    price.currency !== 'USD' ||
    !positiveDecimal(price.price) ||
    !validTime(price.sourceTime) ||
    !validTime(price.availableAt) ||
    laterThan(price.sourceTime, price.availableAt) ||
    laterThan(price.availableAt, asOf)
  )
    return { reason: 'invalid' };
  if (laterThan(asOf, price.sourceTime, 30)) return { reason: 'stale' };
  if (exceedsPriceMove(price.price, close, maxMove)) return { reason: 'price_move' };
  return { price: price.price };
}
