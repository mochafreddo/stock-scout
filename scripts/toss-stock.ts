import { type TossClient, TossError } from './toss-client.ts';
import { currencyPattern, decimal, record, symbolPattern } from './toss-values.ts';

export const securityTypes = new Set([
  'STOCK',
  'FOREIGN_STOCK',
  'DEPOSITARY_RECEIPT',
  'INFRASTRUCTURE_FUND',
  'REIT',
  'ETF',
  'FOREIGN_ETF',
  'ETN',
  'STOCK_WARRANTS',
]);
export const isinPattern = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
export const usMarkets = new Set(['NYSE', 'NASDAQ', 'AMEX', 'US_ETC']);
export const marketPattern = /^[A-Z][A-Z0-9_]*$/;
type StockChoice = { symbol: string; name: string | null; market: string; isinCode: string | null };
export function listingKey(market: string, isinCode: string | null) {
  return `${market}/${isinCode ?? ''}`;
}

export class AmbiguousStock extends TossError {
  readonly choices: StockChoice[];
  constructor(choices: StockChoice[]) {
    super('IDENTITY_AMBIGUOUS');
    this.choices = choices;
  }
}

function stockChoice(row: Record<string, unknown>, symbol: string): StockChoice | undefined {
  if (
    row.symbol !== symbol ||
    typeof row.market !== 'string' ||
    !marketPattern.test(row.market) ||
    typeof row.isinCode !== 'string' ||
    (row.isinCode !== '' && !isinPattern.test(row.isinCode))
  )
    return;
  return {
    symbol,
    market: row.market,
    isinCode: row.isinCode || null,
    name: typeof row.name === 'string' && row.name.trim() ? row.name : null,
  };
}

function stockInfo(row: Record<string, unknown>, choice: StockChoice) {
  if (
    !choice.name ||
    typeof row.englishName !== 'string' ||
    typeof row.status !== 'string' ||
    !/^[A-Z][A-Z0-9_]*$/.test(row.status) ||
    typeof row.securityType !== 'string' ||
    typeof row.isCommonShare !== 'boolean' ||
    typeof row.currency !== 'string' ||
    !currencyPattern.test(row.currency) ||
    !decimal(row.sharesOutstanding)
  )
    return;
  return {
    ...choice,
    status: row.status,
    securityType: securityTypes.has(row.securityType) ? row.securityType : null,
  };
}

export function stockQuery(symbol: string | undefined, args: string[]) {
  const [market, isin] = args;
  if (
    !symbol ||
    !symbolPattern.test(symbol) ||
    args.length > 2 ||
    (market !== undefined && !marketPattern.test(market)) ||
    (isin !== undefined && isin !== '-' && !isinPattern.test(isin))
  )
    throw new TossError('INPUT_INVALID');
  return { query: new URLSearchParams({ symbols: symbol }), symbol, market, isin };
}

export function matchesListing(
  row: Record<string, unknown>,
  { symbol, market, isin }: { symbol: string; market?: string; isin?: string },
) {
  return (
    row.symbol === symbol &&
    (market === undefined || row.market === market) &&
    (isin === undefined || row.isinCode === (isin === '-' ? null : isin))
  );
}

export function matchesStockQuery(
  response: {
    source: Record<string, unknown>;
    data: Record<string, unknown>[];
    status?: unknown;
  },
  request: ReturnType<typeof stockQuery>,
) {
  const { source, data, status } = response;
  return (
    source.endpoint === '/api/v1/stocks' &&
    (status === 'error' || (data.length === 1 && matchesListing(data[0], request)))
  );
}

export async function confirmUsMarket(client: TossClient, symbol: string) {
  const rows = await client.get(`/api/v1/stocks?${new URLSearchParams({ symbols: symbol })}`);
  const identity = stockResult(rows, symbol);
  if (identity.omissions.some(({ reason }) => reason === 'invalid_item'))
    throw new TossError('RESPONSE_INVALID');
  const market = identity.data[0].market;
  if (!usMarkets.has(market)) throw new TossError('UNSUPPORTED');
  return market;
}

export function stockResult(value: unknown, symbol: string, market?: string, isin?: string) {
  if (!Array.isArray(value)) throw new TossError('RESPONSE_INVALID');
  const rows: unknown[] = value;
  const listings = new Map<string, { choice: StockChoice; row: Record<string, unknown> | null }>();
  const omissions: { index?: number; symbol?: string; reason: string }[] = [];
  for (const [index, value] of rows.entries()) {
    const row = record(value) ? value : null;
    const choice = row && stockChoice(row, symbol);
    if (!choice) {
      omissions.push({ index, reason: 'invalid_item' });
      continue;
    }
    if ((market && choice.market !== market) || (isin && (choice.isinCode ?? '-') !== isin))
      continue;
    const key = listingKey(choice.market, choice.isinCode);
    const listing = listings.get(key);
    if (listing) {
      listing.row = null;
      if (listing.choice.name !== choice.name) listing.choice.name = null;
    } else listings.set(key, { choice, row });
  }
  if (!listings.size) throw new TossError(omissions.length ? 'RESPONSE_INVALID' : 'NOT_FOUND');
  const candidates = [...listings.values()];
  if (candidates.length > 1) throw new AmbiguousStock(candidates.map(({ choice }) => choice));
  const [listing] = candidates;
  if (!listing.row) throw new TossError('RESPONSE_INVALID');
  const stock = stockInfo(listing.row, listing.choice);
  if (!stock) throw new TossError('RESPONSE_INVALID');
  if (stock.securityType === null) omissions.push({ symbol, reason: 'type_unknown' });
  return { data: [stock], omissions };
}
