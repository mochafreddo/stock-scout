import type { market } from './candidate-report.ts';
import { decimal, nonnegativeDecimal, record, symbolPattern } from './toss-values.ts';

type Holding = {
  symbol: string;
  name: string;
  quantity: string;
  averagePurchasePriceUSD: string;
  marketValueUSD: string;
};

export function collectAccount(read: typeof market) {
  const holdings = read('holdings');
  const power = read('buying-power', 'USD');
  const items = holdings.data[0]?.items;
  const source = holdings.source;
  const validSource =
    holdings.status !== 'error' &&
    holdings.data.length === 1 &&
    source.endpoint === '/api/v1/holdings' &&
    source.scope === 'KR_US_stocks_excluding_options_bonds' &&
    source.quantityUnit === 'securities' &&
    source.priceUnit === 'currency_per_security' &&
    source.symbol === undefined &&
    typeof source.accountAlias === 'string';
  const summaryOnly =
    holdings.omissions.length > 0 &&
    holdings.omissions.every(
      ({ reason, field, index }) =>
        reason === 'invalid_summary' &&
        index === undefined &&
        typeof field === 'string' &&
        ['totalPurchaseAmount', 'marketValue', 'profitLoss', 'dailyProfitLoss'].includes(field),
    );
  let holdingsStatus: 'complete' | 'partial' | 'unavailable' = validSource
    ? holdings.status === 'partial' && !summaryOnly
      ? 'partial'
      : 'complete'
    : 'unavailable';
  const rows: Holding[] = [];
  if (validSource && Array.isArray(items)) {
    for (const item of items) {
      if (record(item) && item.marketCountry === 'KR') continue;
      if (
        !record(item) ||
        item.marketCountry !== 'US' ||
        item.currency !== 'USD' ||
        typeof item.symbol !== 'string' ||
        !symbolPattern.test(item.symbol) ||
        typeof item.name !== 'string' ||
        !decimal(item.quantity) ||
        !nonnegativeDecimal(item.averagePurchasePrice) ||
        !record(item.marketValue) ||
        !decimal(item.marketValue.amount)
      ) {
        holdingsStatus = 'partial';
        continue;
      }
      rows.push({
        symbol: item.symbol,
        name: item.name,
        quantity: item.quantity,
        averagePurchasePriceUSD: item.averagePurchasePrice,
        marketValueUSD: item.marketValue.amount,
      });
    }
  } else if (validSource) holdingsStatus = 'partial';
  const amount = power.data[0];
  const validPower =
    power.status === 'success' &&
    power.data.length === 1 &&
    power.source.endpoint === '/api/v1/buying-power' &&
    power.source.currency === 'USD' &&
    power.source.scope === 'cash_based_excluding_margin' &&
    typeof power.source.accountAlias === 'string' &&
    (!validSource || source.accountAlias === power.source.accountAlias) &&
    amount.currency === 'USD' &&
    decimal(amount.cashBuyingPower);
  return {
    rows,
    holdingsStatus,
    holdingsRetrievedAt: holdings.retrievedAt,
    cashBuyingPowerUSD: validPower ? String(amount.cashBuyingPower) : null,
    powerRetrievedAt: power.retrievedAt,
  };
}
