import { validDate } from './toss-sessions.ts';
import { record } from './toss-values.ts';
import { type PilotItem, pilotItems } from './trading-data-access.ts';

function integer(min: number, max = Number.MAX_SAFE_INTEGER) {
  return (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}
function code(...values: string[]) {
  return (value: unknown) => typeof value === 'string' && values.includes(value);
}

const day = integer(1, 20);
const candidate = integer(0, 7);
const member = integer(0, 99);
const amount = integer(0);
const signed = integer(Number.MIN_SAFE_INTEGER);
const fields: Record<PilotItem, Record<string, (v: unknown) => boolean>> = {
  sample: {
    member,
    market: code('NYSE', 'NASDAQ', 'AMEX'),
    symbol: (v) => typeof v === 'string' && /^[A-Z0-9.-]{1,16}$/.test(v),
    isin: (v) => typeof v === 'string' && /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(v),
    selected: validDate,
  },
  decisions: {
    day,
    candidate,
    member,
    action: code('buy', 'sell', 'hold'),
    reason: code('signal', 'no_signal', 'missing', 'risk', 'restricted', 'budget'),
  },
  fills: {
    day,
    candidate,
    member,
    side: code('buy', 'sell'),
    amountCents: amount,
    quantityMicros: integer(1),
    feeCents: amount,
  },
  balances: {
    day,
    candidate,
    cashCents: amount,
    positions: (v) =>
      Array.isArray(v) &&
      v.length <= 5 &&
      Array.from(v).every(
        (p) =>
          record(p) &&
          Object.keys(p).length === 2 &&
          member(p.member) &&
          integer(1)(p.quantityMicros),
      ),
  },
  valuation: {
    day,
    candidate,
    equityCents: amount,
    realizedCents: signed,
    unrealizedCents: signed,
    drawdownBps: integer(0, 10000),
  },
  risk: { day, candidate, stage: code('normal', 'warning', 'stop_buy', 'stop_trading') },
  recovery: { day, status: code('interrupted', 'reconciled', 'failed') },
  statistics: { candidate, outcome: code('positive', 'flat', 'negative', 'unknown') },
  operations: { day, status: code('completed', 'failed', 'skipped') },
};

export function pilotRecord(input: unknown) {
  const row = structuredClone(input);
  if (!record(row)) throw new Error('Invalid pilot item');
  const item = pilotItems.find((key) => row.item === key);
  if (!item) throw new Error('Invalid pilot item');
  const schema = fields[item];
  if (
    Object.keys(row).length !== Object.keys(schema).length + 1 ||
    !Object.entries(schema).every(([key, check]) => Object.hasOwn(row, key) && check(row[key]))
  )
    throw new Error('Invalid pilot fields');
  return { item, body: JSON.stringify(row) };
}
