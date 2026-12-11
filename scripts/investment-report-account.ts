import type { market } from './candidate-report.ts';
import { safeAccountError } from './toss-account.ts';
import { decimal, nonnegativeDecimal, record, symbolPattern, validTime } from './toss-values.ts';

type Holding = {
  symbol: string;
  name: string;
  quantity: string;
  averagePurchasePriceUSD: string;
  marketValueUSD: string;
};

export function collectAccount(read: typeof market) {
  const snapshot = read('account-snapshot');
  const commonError =
    snapshot.status === 'error'
      ? snapshot.retrievedAt === null && snapshot.error === 'CLI_RESULT_UNAVAILABLE'
        ? 'CLI_RESULT_UNAVAILABLE'
        : safeAccountError(snapshot.error)
      : null;
  const data =
    snapshot.source.endpoint === 'local:account-snapshot' && snapshot.data.length === 1
      ? snapshot.data[0]
      : undefined;
  const holdings = data?.holdings;
  const power = data?.power;
  const rows: Holding[] = [];
  let holdingsStatus: 'complete' | 'partial' | 'unavailable' = 'unavailable';
  let holdingsRetrievedAt: string | null = null;
  let holdingsError = commonError ?? 'RESPONSE_INVALID';
  if (!commonError && record(holdings)) {
    if (holdings.error !== undefined) holdingsError = safeAccountError(holdings.error);
    else if (
      validTime(holdings.retrievedAt) &&
      record(holdings.value) &&
      typeof holdings.value.partial === 'boolean' &&
      Array.isArray(holdings.value.rows)
    ) {
      holdingsStatus = holdings.value.partial ? 'partial' : 'complete';
      holdingsRetrievedAt = holdings.retrievedAt;
      for (const row of holdings.value.rows) {
        if (
          !record(row) ||
          typeof row.symbol !== 'string' ||
          !symbolPattern.test(row.symbol) ||
          typeof row.name !== 'string' ||
          !decimal(row.quantity) ||
          !nonnegativeDecimal(row.averagePurchasePriceUSD) ||
          !decimal(row.marketValueUSD)
        ) {
          holdingsStatus = 'partial';
          continue;
        }
        const { symbol, name, quantity, averagePurchasePriceUSD, marketValueUSD } = row;
        rows.push({ symbol, name, quantity, averagePurchasePriceUSD, marketValueUSD });
      }
    }
  }
  const validPower =
    !commonError &&
    record(power) &&
    power.error === undefined &&
    validTime(power.retrievedAt) &&
    decimal(power.value);
  return {
    rows,
    holdingsStatus,
    holdingsError: holdingsStatus === 'complete' ? null : holdingsError,
    holdingsRetrievedAt,
    cashBuyingPowerUSD: validPower ? power.value : null,
    powerError: validPower
      ? null
      : (commonError ??
        (record(power) && power.error !== undefined
          ? safeAccountError(power.error)
          : 'RESPONSE_INVALID')),
    powerRetrievedAt: validPower ? power.retrievedAt : null,
  };
}
