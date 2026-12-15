import {
  laterThan,
  nonblankText,
  nonnegativeDecimal,
  positiveDecimal,
  validTime,
} from './toss-values.ts';
import { allocatePortfolio, type PortfolioAccount, withDisputedBuys } from './trading-portfolio.ts';
import type { TradingReplayFrame } from './trading-replay.ts';
import { type RiskDay, simulateTradingRisk } from './trading-risk.ts';
import { evaluateTradingStrategy, type TradingStrategy } from './trading-strategy.ts';
import { classifyEtf } from './trading-universe.ts';

type Day = {
  frame: TradingReplayFrame;
  krwPerUsdHundredths: bigint;
  availableAt: string;
  priceBasis: 'raw';
  actions: readonly {
    listingId: string;
    id: string;
    dividendUsd: string;
    splitFrom: bigint;
    splitTo: bigint;
  }[];
};
export type TradingBacktestInput = {
  executionBasis?: 'next_open';
  strategy: TradingStrategy;
  replacement?: { incumbent: TradingStrategy; costUsdCents: bigint };
  initialUsdCents: bigint;
  benchmark: {
    listingId: string;
    index: 'S&P 500';
    source: string;
    availableAt: string;
    market: string;
    symbol: string;
    isinCode: string | null;
    validFrom: string;
    validThrough: string;
    category: 'ordinary_equity';
    leveraged: false;
    inverse: false;
  };
  costs: { taxBps: number; transactionBps: number; fxBps: number };
  days: readonly Day[];
};
type Position = { quantityMicros: bigint; entryDate: string };
type Order = {
  date: string;
  listingId: string;
  side: 'buy' | 'sell';
  sourceTime: string;
  referencePriceUsd: string;
  plannedQuantityMicros?: bigint;
  plannedUsdCents: bigint;
  filledUsdCents: bigint;
  quantityMicros: bigint;
  feeUsdCents: bigint;
  taxUsdCents: bigint;
  transactionUsdCents: bigint;
  fxUsdCents: bigint;
  totalUsdCents: bigint;
};

const scale = 10n ** 30n;
function priceUnits(text: string) {
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole + fraction.padEnd(30, '0'));
}

export class MissingBacktestPrice extends RangeError {}
export function adjustPosition(shares: bigint, action: Day['actions'][number]) {
  const { listingId, dividendUsd, splitFrom, splitTo } = action;
  if (!nonnegativeDecimal(dividendUsd) || splitFrom <= 0n || splitTo <= 0n)
    throw new RangeError('Invalid corporate action');
  const numerator = shares * splitTo;
  if (numerator % splitFrom !== 0n) throw new RangeError('Split needs a fractional settlement');
  return {
    listingId,
    quantityMicros: String(numerator / splitFrom),
    dividendCents: String((shares * priceUnits(dividendUsd)) / (10000n * scale)),
  };
}

function prepare({
  executionBasis,
  strategy,
  days,
  benchmark,
  costs,
  initialUsdCents,
}: TradingBacktestInput) {
  if (
    days.length < 2 ||
    typeof initialUsdCents !== 'bigint' ||
    initialUsdCents <= 0n ||
    [costs.taxBps, costs.fxBps, costs.transactionBps].some(
      (rate) => !Number.isInteger(rate) || rate < 0 || rate > 10000,
    )
  )
    throw new RangeError('Invalid backtest period, capital or costs');
  if (
    benchmark.index !== 'S&P 500' ||
    !validTime(benchmark.availableAt) ||
    laterThan(benchmark.availableAt, days[0].frame.asOf)
  )
    throw new RangeError('Unknown benchmark');
  const events = new Set<string>();
  days.forEach(({ frame, krwPerUsdHundredths, availableAt, priceBasis, actions }, index) => {
    if (
      typeof krwPerUsdHundredths !== 'bigint' ||
      krwPerUsdHundredths <= 0n ||
      (index > 0 && frame.date <= days[index - 1].frame.date)
    )
      throw new RangeError('Invalid exchange rate or date');
    if (
      priceBasis !== 'raw' ||
      !Array.isArray(actions) ||
      !validTime(availableAt) ||
      laterThan(availableAt, frame.asOf)
    )
      throw new RangeError('Unconfirmed corporate actions or prices');
    const start = frame.session?.startTime;
    if (
      executionBasis &&
      (!start ||
        laterThan(availableAt, start) ||
        laterThan(benchmark.availableAt, start) ||
        frame.lateOpeningInputs ||
        frame.listings.some(
          (row) =>
            (row.historyAvailableAt && laterThan(row.historyAvailableAt, start)) ||
            row.bars.some((bar) => !bar.availableAt || laterThan(bar.availableAt, start)),
        ))
    )
      throw new RangeError('Evidence available after open');
    const adjusted = new Set<string>();
    for (const action of actions) {
      if (
        !nonblankText(action.id) ||
        events.has(action.id) ||
        adjusted.has(action.listingId) ||
        !frame.listings.some(
          (row) =>
            [row.market, row.symbol, row.isinCode].filter(Boolean).join(':') === action.listingId,
        ) ||
        typeof action.splitFrom !== 'bigint' ||
        typeof action.splitTo !== 'bigint' ||
        !nonnegativeDecimal(action.dividendUsd) ||
        action.splitFrom <= 0n ||
        action.splitTo <= 0n
      )
        throw new RangeError('Invalid corporate action');
      events.add(action.id);
      adjusted.add(action.listingId);
    }
  });
  return days.map(({ frame, krwPerUsdHundredths, actions }, index) => {
    const result = evaluateTradingStrategy(strategy, frame, executionBasis);
    const unavailable = new Set(
      result.decisions
        .filter(
          (d) =>
            (d.signal === 'excluded' &&
              !(d.reason === 'OUTSIDE_COMMON_UNIVERSE' && d.listingId === benchmark.listingId)) ||
            d.signal === 'unavailable',
        )
        .map((d) => d.listingId),
    );
    const prices = new Map<
      string,
      { units: bigint; referencePriceUsd: string; sourceTime: string }
    >();
    for (const row of frame.listings) {
      const id = [row.market, row.symbol, row.isinCode].filter(Boolean).join(':');
      const open = executionBasis ? row.dailyOpen : null;
      if (
        executionBasis &&
        (row.eligibility.eligible || row.repeatedGap) &&
        !open &&
        !unavailable.has(id)
      )
        throw new MissingBacktestPrice('Missing daily open');
      const price = open
        ? { price: open.price, sourceTime: open.availableAt }
        : row.execution?.price;
      if (!price || (executionBasis && !open)) continue;
      const quote = row.execution?.quote;
      if (
        (unavailable.has(id) && !strategy.study) ||
        !positiveDecimal(price.price) ||
        !validTime(price.sourceTime) ||
        laterThan(price.sourceTime, frame.asOf) ||
        (!open && laterThan(frame.asOf, price.sourceTime, strategy.maxAgeSeconds))
      )
        continue;
      const units = priceUnits(price.price);
      if (id === benchmark.listingId) {
        if (
          classifyEtf(row, [{ ...benchmark, observedAt: benchmark.availableAt }], frame.asOf) !==
          'ELIGIBLE_ETF'
        )
          throw new RangeError('Benchmark ETF identity or classification not confirmed');
        const prior = row.bars.at(-1);
        if (!prior || (index > 0 && prior.date !== days[index - 1].frame.date))
          throw new RangeError('Missing trading date');
        const close = priceUnits(prior.closePrice);
        if (!open && quote) {
          const bid = priceUnits(quote.bid);
          if (
            index === 0 &&
            (laterThan(frame.asOf, quote.sourceTime, strategy.maxAgeSeconds) ||
              (priceUnits(quote.ask) - bid) * 10000n > bid * BigInt(strategy.maxSpreadBps) ||
              (units > close ? units - close : close - units) * 10000n >
                close * BigInt(strategy.maxPriceMoveBps))
          )
            throw new RangeError('Benchmark entry held');
        }
      }
      prices.set(id, { units, referencePriceUsd: price.price, sourceTime: price.sourceTime });
    }
    if (!prices.has(benchmark.listingId))
      throw new MissingBacktestPrice('Unconfirmed benchmark price');
    function price(id: string) {
      const value = prices.get(id);
      if (!value) throw new MissingBacktestPrice('Missing execution price');
      return value;
    }
    if (!strategy.study && actions.some((a) => !prices.has(a.listingId)))
      throw new RangeError('Invalid corporate action');
    return { result, price, krwPerUsdHundredths, actions };
  });
}

type Schedule = ReturnType<typeof prepare>;

type Stress = { target: Order | undefined; percent: 0 | 50 };

function simulate(
  input: TradingBacktestInput,
  schedule: Schedule,
  slippageBps: number,
  stress?: Stress,
  benchmark = false,
) {
  const { initialUsdCents, strategy, costs } = input;
  const slip = BigInt(slippageBps);
  const buyRate = BigInt(strategy.feeBps + costs.transactionBps + costs.fxBps);
  function charges(amount: bigint, sale = false) {
    const charge = (bps: number) => (amount * BigInt(bps) + 9999n) / 10000n;
    const feeUsdCents = charge(strategy.feeBps);
    const transactionUsdCents = charge(costs.transactionBps);
    const fxUsdCents = charge(costs.fxBps);
    const taxUsdCents = sale ? charge(costs.taxBps) : 0n;
    return {
      feeUsdCents,
      transactionUsdCents,
      fxUsdCents,
      taxUsdCents,
      totalUsdCents: feeUsdCents + transactionUsdCents + fxUsdCents + taxUsdCents,
    };
  }
  const positions = new Map<string, Position>();
  const closedTrades: { listingId: string; entryDate: string; exitDate: string }[] = [];
  const orders: Order[] = [];
  const scope = {
    accountId: 'backtest',
    strategyVersion: strategy.version,
    initialKrw: (initialUsdCents * schedule[0].krwPerUsdHundredths) / 10000n,
  };
  let high: RiskDay | undefined;
  let highKrwE4 = scope.initialKrw * 10000n;
  let locked = 0;
  function risk(date: string, account: PortfolioAccount) {
    const day = { accountId: scope.accountId, date, account, flows: [] };
    const result = simulateTradingRisk(scope, high ? [high, day] : [day]);
    if (result.stage >= 20) locked = Math.max(locked, result.stage);
    return Math.max(locked, result.stage);
  }
  const replacementCostUsdCents = benchmark ? 0n : (input.replacement?.costUsdCents ?? 0n);
  let cash = initialUsdCents - replacementCostUsdCents;
  let peak = initialUsdCents;
  let maxDrawdownPercent = 0;
  const days = schedule.map(({ result, price, krwPerUsdHundredths, actions }, index) => {
    const date = result.date;
    let entries = 0;
    let exits = 0;
    let dividendsUsdCents = 0n;
    const adjustments = [];
    for (const action of actions) {
      const previous = positions.get(action.listingId);
      if (!previous) continue;
      const adjustment = adjustPosition(previous.quantityMicros, action);
      adjustments.push(adjustment);
      dividendsUsdCents += BigInt(adjustment.dividendCents);
      positions.set(action.listingId, {
        ...previous,
        quantityMicros: BigInt(adjustment.quantityMicros),
      });
    }
    cash += dividendsUsdCents;
    let availableUsdCents = cash;
    function filled(side: Order['side'], listingId: string, amount: bigint) {
      if (!stress) return amount;
      const target = stress.target;
      if (target?.date === date && target.side === side && target.listingId === listingId)
        return (amount * BigInt(stress.percent)) / 100n;
      return amount;
    }
    function account(): PortfolioAccount {
      return {
        cashKrw: 0n,
        cashUsdCents: cash,
        availableUsdCents,
        krwPerUsdHundredths,
        reservations: [],
        triggeredConditions: [],
        holdings: [...positions].map(([listingId, { quantityMicros }]) => ({
          listingId,
          currency: 'USD',
          value: (quantityMicros * price(listingId).units) / (10000n * scale),
        })),
      };
    }
    const opening = account();
    const openingEquity = opening.holdings.reduce((sum, row) => sum + row.value, cash);
    const reserve = benchmark ? 0n : (openingEquity + 4n) / 5n;
    let stage = benchmark ? 0 : risk(date, opening);
    for (const listingId of result.sellListingIds) {
      if (benchmark || stage >= 30) break;
      const position = positions.get(listingId);
      if (!position) continue;
      const { entryDate } = position;
      const { units, sourceTime, referencePriceUsd } = price(listingId);
      const plannedUsdCents = (position.quantityMicros * units) / (10000n * scale);
      const quantityMicros = filled('sell', listingId, position.quantityMicros);
      const filledUsdCents = (quantityMicros * units * (10000n - slip)) / (100000000n * scale);
      const fees = charges(filledUsdCents, true);
      cash += filledUsdCents - fees.totalUsdCents;
      if (cash < availableUsdCents) availableUsdCents = cash;
      const remaining = position.quantityMicros - quantityMicros;
      if (remaining) positions.set(listingId, { entryDate, quantityMicros: remaining });
      else {
        positions.delete(listingId);
        exits++;
        closedTrades.push({ listingId, entryDate, exitDate: date });
      }
      orders.push({
        date,
        listingId,
        side: 'sell',
        sourceTime,
        referencePriceUsd,
        plannedQuantityMicros: position.quantityMicros,
        plannedUsdCents,
        filledUsdCents,
        quantityMicros,
        ...fees,
      });
      stage = risk(date, account());
    }
    function buy(listingId: string, proposed: bigint) {
      let amountUsdCents = proposed;
      while (
        amountUsdCents > 0n &&
        amountUsdCents + charges(amountUsdCents).totalUsdCents > availableUsdCents - reserve
      )
        amountUsdCents--;
      if (!amountUsdCents) {
        if (benchmark) throw new RangeError('Insufficient cash for benchmark');
        return;
      }
      const filledUsdCents = filled('buy', listingId, amountUsdCents);
      const { units, sourceTime, referencePriceUsd } = price(listingId);
      const quantityMicros = (filledUsdCents * 100000000n * scale) / (units * (10000n + slip));
      if (filledUsdCents && !quantityMicros) throw new RangeError('Order below share precision');
      const fees = charges(filledUsdCents);
      orders.push({
        date,
        listingId,
        side: 'buy',
        sourceTime,
        referencePriceUsd,
        plannedUsdCents: amountUsdCents,
        filledUsdCents,
        quantityMicros,
        ...fees,
      });
      if (!filledUsdCents) return;
      const spent = filledUsdCents + fees.totalUsdCents;
      cash -= spent;
      availableUsdCents -= spent;
      const previous = positions.get(listingId);
      if (!previous) entries++;
      positions.set(listingId, {
        quantityMicros: quantityMicros + (previous?.quantityMicros ?? 0n),
        entryDate: previous?.entryDate ?? date,
      });
      if (!benchmark) stage = risk(date, account());
    }
    if (benchmark) {
      if (index === 0) buy(input.benchmark.listingId, (cash * 10000n) / (10000n + buyRate));
    } else {
      const disputed: string[] = [];
      for (const signal of result.buySignals) {
        if (stage >= 20 || availableUsdCents <= reserve) break;
        const { allocations, excluded } = allocatePortfolio(
          { ...account(), availableUsdCents: availableUsdCents - reserve },
          [withDisputedBuys(signal, disputed)],
          buyRate,
        );
        if (excluded[0]?.reason === 'allocation_unconfirmed') disputed.push(signal.listingId);
        const [order] = allocations;
        if (!order) continue;
        buy(order.listingId, order.amountUsdCents);
      }
    }
    const closing = account();
    const equityUsdCents = closing.holdings.reduce((sum, row) => sum + row.value, cash);
    const equityKrwE4 = equityUsdCents * krwPerUsdHundredths;
    if (!benchmark && equityKrwE4 > highKrwE4) {
      high = { accountId: scope.accountId, date, account: closing, flows: [] };
      highKrwE4 = equityKrwE4;
    }
    if (equityUsdCents > peak) peak = equityUsdCents;
    maxDrawdownPercent = Math.max(
      maxDrawdownPercent,
      Number((peak - equityUsdCents) * 100n) / Number(peak),
    );
    return {
      date,
      ...(strategy.study && !benchmark && { studyDecisions: result.decisions, adjustments }),
      entries,
      exits,
      krwPerUsdHundredths,
      equityKrwE4,
      riskStage: benchmark ? null : stage,
      cashUsdCents: cash,
      availableUsdCents,
      equityUsdCents,
      dividendsUsdCents,
      positions: Object.fromEntries(positions),
    };
  });
  const end = days[days.length - 1];
  const elapsed = (Date.parse(end.date) - Date.parse(days[0].date)) / 86400000;
  const cagrPercent =
    100 * ((Number(end.equityUsdCents) / Number(initialUsdCents)) ** (365 / elapsed) - 1);
  if (!Number.isFinite(cagrPercent) || !Number.isFinite(maxDrawdownPercent))
    throw new RangeError('Invalid performance');
  return {
    days,
    orders,
    closedTrades,
    cagrPercent,
    maxDrawdownPercent,
    slippageBps,
    stress,
    replacementCostUsdCents,
    riskBreach: locked >= 20,
  };
}

function scenarios(input: TradingBacktestInput, schedule: Schedule) {
  const { slippageBps, stressSlippageBps } = input.strategy;
  const base = simulate(input, schedule, slippageBps);
  function largest(side: Order['side']) {
    let selected: Order | undefined;
    for (const row of base.orders)
      if (row.side === side && (!selected || row.plannedUsdCents > selected.plannedUsdCents))
        selected = row;
    return selected;
  }
  const buy = largest('buy');
  const sell = largest('sell');
  function adverse(target: Order | undefined, percent: 0 | 50) {
    return simulate(input, schedule, slippageBps, { target, percent });
  }
  return {
    base,
    slippage: simulate(input, schedule, stressSlippageBps),
    buyMiss: adverse(buy, 0),
    buyHalf: adverse(buy, 50),
    sellMiss: adverse(sell, 0),
    sellHalf: adverse(sell, 50),
  };
}

type Path = ReturnType<typeof simulate>;
function difference(candidate: Path, reference: Path) {
  return {
    excessCagrPoints: candidate.cagrPercent - reference.cagrPercent,
    drawdownReductionPoints: reference.maxDrawdownPercent - candidate.maxDrawdownPercent,
  };
}

export function runTradingBacktest(input: TradingBacktestInput) {
  const { strategy, replacement } = input;
  const schedule = prepare(input);
  let incumbentPaths: ReturnType<typeof scenarios> | undefined;
  let prior: Schedule | undefined;
  if (replacement) {
    const { incumbent, costUsdCents } = replacement;
    if (
      incumbent.version === strategy.version ||
      incumbent.evaluation !== strategy.evaluation ||
      incumbent.from !== strategy.from ||
      incumbent.through !== strategy.through ||
      typeof costUsdCents !== 'bigint' ||
      costUsdCents < 0n ||
      costUsdCents >= input.initialUsdCents
    )
      throw new RangeError('Incomparable replacement');
    const previous = { ...input, strategy: incumbent, replacement: undefined };
    prior = prepare(previous);
    incumbentPaths = scenarios(previous, prior);
  }
  const coverage = schedule.map(({ result }, index) => {
    const other = prior?.[index].result;
    return {
      date: result.date,
      asOf: result.asOf,
      independent: result.independent && (!other || other.independent),
      reasons: [...new Set([...result.reasons, ...(other?.reasons ?? [])])],
    };
  });
  const independent = coverage.every((day) => day.independent);
  const candidate = scenarios(input, schedule);
  const standard = simulate(input, schedule, strategy.slippageBps, undefined, true);
  const stressed = simulate(input, schedule, strategy.stressSlippageBps, undefined, true);
  function compare(key: keyof typeof candidate) {
    const path = candidate[key];
    const benchmark = key === 'slippage' ? stressed : standard;
    const incumbent = incumbentPaths?.[key];
    return {
      ...path,
      benchmark,
      incumbent,
      againstBenchmark: difference(path, benchmark),
      againstIncumbent: incumbent ? difference(path, incumbent) : undefined,
    };
  }
  const paths = {
    base: compare('base'),
    slippage: compare('slippage'),
    buyMiss: compare('buyMiss'),
    buyHalf: compare('buyHalf'),
    sellMiss: compare('sellMiss'),
    sellHalf: compare('sellHalf'),
  };
  return {
    strategyVersion: strategy.version,
    from: coverage[0].date,
    through: coverage[coverage.length - 1].date,
    initialUsdCents: input.initialUsdCents,
    costs: { ...input.costs, feeBps: strategy.feeBps },
    benchmark: { ...input.benchmark },
    incumbentVersion: replacement?.incumbent.version,
    evaluation: strategy.evaluation,
    coverage,
    independent,
    completeScenarios: Object.values(paths).every(
      ({ stress, incumbent }) =>
        (!stress || !!stress.target) && (!incumbent?.stress || !!incumbent.stress.target),
    ),
    independentTrades: independent ? candidate.base.closedTrades : [],
    paths,
    riskBreach: Object.values(paths).some((path) => path.riskBreach),
  };
}

export type TradingBacktestResult = ReturnType<typeof runTradingBacktest>;
