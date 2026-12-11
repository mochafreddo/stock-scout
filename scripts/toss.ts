import { accountQuery, accountSnapshot } from './toss-account.ts';
import {
  candleBatchQuery,
  candleQuery,
  queryCandleBatch,
  queryCandlePage,
} from './toss-candles.ts';
import { isAccountScope, readinessResult, TossClient, TossError } from './toss-client.ts';
import { discoveryQuery, rankingsEndpoint } from './toss-discovery.ts';
import { marketQuery } from './toss-market.ts';
import { orderDraft } from './toss-order-draft.ts';
import { priceAge, priceQuery, priceResult } from './toss-prices.ts';
import { sessionQuery, usCalendarEndpoint } from './toss-sessions.ts';
import { AmbiguousStock, stockQuery, stockResult } from './toss-stock.ts';

const interruption = new AbortController();
const interrupt = () => interruption.abort();
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
let client: TossClient | undefined;
function openClient(mode?: 'batch') {
  client = new TossClient(process.env.TOSS_STATE_DIR, interruption.signal, mode);
  return client;
}

function errorDetail(error: unknown) {
  const code = error instanceof TossError ? error.code : 'INTERNAL_ERROR';
  let detail = {
    code,
    ...(error instanceof AmbiguousStock ? { choices: error.choices } : {}),
    ...(error instanceof TossError
      ? { providerCode: error.providerCode, requestId: error.requestId }
      : {}),
  };
  for (const field of ['choices', 'providerCode', 'requestId'] as const)
    if (
      detail[field] !== undefined &&
      client?.containsAccountIdentifier(JSON.stringify(detail[field]))
    )
      delete detail[field];
  if (client?.containsSecret(JSON.stringify(detail))) detail = { code: 'SENSITIVE_OUTPUT' };
  return detail;
}
const [command, symbols, ...rest] = process.argv.slice(2);
const endpoints: Record<string, string> = {
  stock: '/api/v1/stocks',
  prices: '/api/v1/prices',
  rankings: rankingsEndpoint,
  tradable: '/api/v1/stocks/all',
  orderbook: '/api/v1/orderbook',
  trades: '/api/v1/trades',
  candles: '/api/v1/candles',
  'candles-batch': '/api/v1/candles',
  sessions: usCalendarEndpoint,
  constraints: usCalendarEndpoint,
  'account-select': 'local:account-selection',
  'account-snapshot': 'local:account-snapshot',
  readiness: 'local:readiness',
  'order-draft': 'local:order-draft',
  'buying-power': '/api/v1/buying-power',
  holdings: '/api/v1/holdings',
  transactions: '/api/v1/transactions',
  orders: '/api/v1/orders',
  'conditional-orders': '/api/v1/conditional-orders',
};
const endpoint = Object.hasOwn(endpoints, command) ? endpoints[command] : undefined;
const source = {
  provider: 'tossinvest',
  endpoint,
  freshness: 'unknown',
  ...(endpoint === endpoints.prices ||
  endpoint === endpoints.orderbook ||
  endpoint === endpoints.trades
    ? {
        session: 'unknown',
        snapshot: 'unknown',
        priceUnit: 'currency_per_security',
        ...(endpoint !== endpoints.prices ? { volumeUnit: 'securities' } : {}),
      }
    : {}),
};
try {
  if (command === '--help' && symbols === undefined) {
    console.log(
      JSON.stringify({
        version: 1,
        status: 'success',
        data: {
          commands: [
            {
              name: 'prices',
              usage: 'node scripts/toss.ts prices SYMBOL[,SYMBOL...] [staleAfterSeconds=SECONDS]',
              maxSymbols: 200,
              defaultStaleAfterSeconds: 900,
              priceAge:
                'Elapsed seconds from provider timestamp to retrievedAt; warns only above the threshold. Missing, null and future timestamps are unavailable. No realtime or transport-delay guarantee.',
            },
            {
              name: 'tradable',
              usage:
                'node scripts/toss.ts tradable MARKET [status=STATUS] [securityType=TYPE] [commonShare=true|false]',
            },
            { name: 'rankings', usage: 'node scripts/toss.ts rankings TYPE DURATION [COUNT]' },
            { name: 'stock', usage: 'node scripts/toss.ts stock SYMBOL [MARKET [ISIN]]' },
            { name: 'orderbook', usage: 'node scripts/toss.ts orderbook SYMBOL' },
            {
              name: 'candles',
              usage:
                'node scripts/toss.ts candles SYMBOL INTERVAL [count=COUNT] [adjusted=true|false] [before=TIMESTAMP | date=YYYY-MM-DD]',
              intervals: ['1d', '1m'],
              defaultCount: 100,
              maxCount: 200,
              dateSelection: {
                interval: '1d',
                market: 'provider_verified_US',
                timeZone: 'America/New_York',
                boundary: 'inclusive_trade_date',
                conflictsWith: 'before',
                continuation: 'copy_page_nextBefore_to_before_without_date',
                completion: 'unknown',
                inProgress: 'unknown',
              },
            },
            {
              name: 'candles-batch',
              usage:
                'node scripts/toss.ts candles-batch SYMBOL[,SYMBOL...] [count=COUNT] [adjusted=true|false] [before=TIMESTAMP | date=YYYY-MM-DD]',
              maxSymbols: 20,
              interval: '1d',
              defaultCount: 100,
              maxCount: 200,
              executionLimits: { maxSeconds: 120, maxHttpTransmissions: 40, maxHttpSeconds: 15 },
              semantics:
                'Sequential one-page daily queries with one budget including market checks, authentication, retries, locks and waits; common HTTP spacing still applies. Limits do not guarantee completion. Date selection uses the same verified US inclusive New York date as candles. Copy each page.nextBefore to the individual candles command without date. Completion and inProgress remain unknown.',
              results:
                'Ordered per-symbol success, partial, error or not_queried. Valid empty pages are usable. Handled SIGINT/SIGTERM and limits preserve completed results and distinguish the current error from unqueried symbols. No automatic file storage, resume or recovery after forced termination/crash.',
            },
            {
              name: 'trades',
              usage: 'node scripts/toss.ts trades SYMBOL [COUNT]',
              defaultCount: 50,
              maxCount: 50,
            },
            {
              name: 'account-select',
              usage: 'node scripts/toss.ts account-select PROTECTED_JSON_FILE',
            },
            {
              name: 'transactions',
              usage:
                'node scripts/toss.ts transactions FROM TO [limit=COUNT] [transactionTypes=TYPE,...] [cursor=CURSOR context=CONTEXT]',
              defaultCount: 20,
              maxCount: 100,
            },
            {
              name: 'orders',
              usage:
                'node scripts/toss.ts orders OPEN [symbol=SYMBOL] [from=DATE] [to=DATE] | orders CLOSED [symbol=SYMBOL] [from=DATE] [to=DATE] [limit=COUNT] [cursor=CURSOR context=CONTEXT]',
            },
            {
              name: 'conditional-orders',
              usage:
                'node scripts/toss.ts conditional-orders OPEN|CLOSED [symbol=SYMBOL] [limit=COUNT] [cursor=CURSOR context=CONTEXT]',
            },
            { name: 'account-snapshot', usage: 'node scripts/toss.ts account-snapshot' },
            { name: 'holdings', usage: 'node scripts/toss.ts holdings [SYMBOL]' },
            { name: 'buying-power', usage: 'node scripts/toss.ts buying-power CURRENCY' },
            { name: 'sessions', usage: 'node scripts/toss.ts sessions DATE' },
            {
              name: 'order-draft',
              usage: 'node scripts/toss.ts order-draft INPUT_JSON_FILE',
              semantics:
                'Offline MARKET draft for USD amount BUY or share quantity SELL using supplied sessions evidence (JSON file up to 1 MiB). Submit manually in the Toss app after checking unknown app conditions.',
            },
            { name: 'constraints', usage: 'node scripts/toss.ts constraints SYMBOL DATE' },
            {
              name: 'readiness',
              usage: 'node scripts/toss.ts readiness',
              semantics:
                'Read-only local observation without HTTP, token issuance or file changes. A wait-only block can include retryAfterMs, the minimum wait after receipt. Does not guarantee provider acceptance, account access, data availability or later query success.',
            },
          ],
        },
      }),
    );
    process.exit(0);
  }
  function read({
    query,
    source: requestSource,
  }: {
    query: URLSearchParams;
    source?: Record<string, unknown>;
  }) {
    Object.assign(source, requestSource);
    return openClient().get(`${source.endpoint}?${query}`);
  }
  async function lookup() {
    if (command === 'order-draft') return orderDraft(symbols, rest);
    if (command === 'readiness') {
      if (symbols !== undefined) throw new TossError('INPUT_INVALID');
      return openClient().readiness();
    }
    if (command === 'account-snapshot') {
      if (symbols !== undefined) throw new TossError('INPUT_INVALID');
      return accountSnapshot(openClient());
    }
    if (isAccountScope(command)) {
      const request = accountQuery(command, symbols, rest);
      return openClient().queryAccount(
        {
          scope: command,
          endpoint: endpoints[command],
          query: request.query,
          context: request.context,
        },
        request.parse,
        (alias) =>
          Object.assign(source, {
            accountAlias: alias,
            snapshot: 'unknown',
            ...request.source,
          }),
      );
    }
    if (command === 'sessions' || command === 'constraints') {
      const request = sessionQuery(command, symbols, rest);
      return request.parse(await read(request));
    }
    if (command === 'candles-batch') {
      const requests = candleBatchQuery(symbols, rest);
      return queryCandleBatch(openClient('batch'), requests, source, errorDetail, (code) =>
        console.error(code),
      );
    }
    if (command === 'candles') {
      const request = candleQuery(symbols, rest);
      Object.assign(source, request.source);
      const result = await queryCandlePage(openClient(), request);
      Object.assign(source, result.source);
      return result;
    }
    if (command === 'orderbook' || command === 'trades') {
      const request = marketQuery(command, symbols, rest);
      return request.parse(await read(request));
    }
    if (command === 'rankings' || command === 'tradable') {
      const request = discoveryQuery(command, symbols, rest);
      const result = request.parse(await read(request));
      if ('source' in result) Object.assign(source, result.source);
      return result;
    }
    if (command === 'stock') {
      const request = stockQuery(symbols, rest);
      return stockResult(await read(request), request.symbol, request.market, request.isin);
    }
    if (command === 'prices') {
      const request = priceQuery(symbols, rest);
      return {
        ...priceResult(await read(request), request),
        staleAfterSeconds: request.staleAfterSeconds,
      };
    }
    throw new TossError('INPUT_INVALID');
  }
  function serializeResult(
    result: { status: string | undefined; data: unknown; omissions: unknown },
    retrievedAt = new Date().toISOString(),
  ) {
    const output = JSON.stringify({ version: 1, ...result, source, retrievedAt });
    if (client?.containsSecret(output)) throw new TossError('SENSITIVE_OUTPUT');
    return output;
  }
  if (command === 'account-select') {
    if (!symbols || rest.length) throw new TossError('INPUT_INVALID');
    const { output, lockCleanupFailed } = await openClient().selectAccount(symbols, (selection) =>
      serializeResult({ status: 'success', data: [selection], omissions: [] }),
    );
    console.log(output);
    if (lockCleanupFailed) console.error('ACCOUNT_LOCK_CLEANUP_FAILED');
  } else {
    const result = await lookup();
    const { data, omissions } = result;
    const status = 'status' in result ? result.status : omissions.length ? 'partial' : 'success';
    if (command !== 'candles-batch' && command !== 'account-snapshot') client?.check();
    const retrievedAt = new Date().toISOString();
    const output = serializeResult(
      {
        status,
        data:
          'staleAfterSeconds' in result
            ? result.data.map((row) => ({
                ...row,
                priceAge: priceAge(row.timestamp, result.staleAfterSeconds, retrievedAt),
              }))
            : data,
        omissions,
        ...('error' in result ? { error: result.error } : {}),
        ...('page' in result ? { page: result.page } : {}),
      },
      retrievedAt,
    );
    console.log(output);
    if ('error' in result && result.error) console.error(result.error.code);
    process.exitCode = status === 'error' ? 1 : status === 'partial' ? 2 : 0;
  }
} catch (error) {
  const detail = errorDetail(error);
  console.log(
    JSON.stringify({
      version: 1,
      status: 'error',
      data:
        command === 'readiness'
          ? readinessResult({
              code: detail.code,
              clockCause: error instanceof TossError ? error.clockCause : undefined,
            }).data
          : [],
      source: client?.containsSecret(JSON.stringify(source)) ? { provider: 'tossinvest' } : source,
      retrievedAt: new Date().toISOString(),
      error: detail,
    }),
  );
  console.error(detail.code);
  process.exitCode = 1;
}

process.removeListener('SIGINT', interrupt);
process.removeListener('SIGTERM', interrupt);
