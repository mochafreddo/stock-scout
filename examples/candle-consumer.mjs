import { usMarkets } from '../scripts/toss-stock.ts';
import {
  compareNonnegativeDecimals,
  decimal,
  laterThan,
  record,
  symbolPattern,
  validTime,
} from '../scripts/toss-values.ts';
import { readJsonInput, requireInput } from './consumer-input.mjs';

const tradeDateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function closeChange(bars) {
  const newest = bars[0];
  const oldest = bars.at(-1);
  let reason;
  if (!laterThan(newest.timestamp, oldest.timestamp)) {
    reason = 'insufficient_distinct_timestamps';
  } else if (
    [newest, oldest].some((endpoint) =>
      bars.some(
        (bar) =>
          !laterThan(bar.timestamp, endpoint.timestamp) &&
          !laterThan(endpoint.timestamp, bar.timestamp) &&
          (bar.currency !== endpoint.currency ||
            compareNonnegativeDecimals(bar.closePrice, endpoint.closePrice) !== 0),
      ),
    )
  ) {
    reason = 'ambiguous_endpoint';
  } else if (newest.currency !== oldest.currency) {
    reason = 'currency_mismatch';
  }
  if (reason) return { closeChangePercent: null, closeChangeUnavailableReason: reason };
  return {
    closeChangePercent:
      Number(oldest.closePrice) === 0
        ? null
        : (Number(newest.closePrice) / Number(oldest.closePrice) - 1) * 100,
  };
}

function assertSafeError(error) {
  requireInput(
    record(error) && typeof error.code === 'string' && error.code.length > 0,
    'CLI error code required',
  );
  requireInput(
    Object.keys(error).every((field) =>
      ['code', 'providerCode', 'requestId', 'choices'].includes(field),
    ),
    'CLI error contains unexpected fields',
  );
  for (const field of ['providerCode', 'requestId'])
    requireInput(
      !Object.hasOwn(error, field) || typeof error[field] === 'string',
      `CLI error ${field} must be a string`,
    );
  requireInput(
    !Object.hasOwn(error, 'choices') ||
      (Array.isArray(error.choices) &&
        error.choices.every(
          (choice) =>
            record(choice) &&
            Object.keys(choice).length === 4 &&
            typeof choice.symbol === 'string' &&
            typeof choice.market === 'string' &&
            (choice.name === null || typeof choice.name === 'string') &&
            (choice.isinCode === null || typeof choice.isinCode === 'string'),
        )),
    'CLI error choices must contain stock choices',
  );
}

const output = readJsonInput();
requireInput(record(output), 'Expected a candle CLI response');
requireInput(output.version === 1, 'Expected CLI version 1');
requireInput(['success', 'partial', 'error'].includes(output.status), 'valid CLI status required');
requireInput(Array.isArray(output.data), 'CLI data must be an array');
const emptyError = output.status === 'error' && !output.data.length;
requireInput(
  record(output.source) &&
    ((emptyError &&
      output.source.provider === 'tossinvest' &&
      Object.keys(output.source).length === 1) ||
      (output.source.endpoint === '/api/v1/candles' &&
        (!Object.hasOwn(output.source, 'interval') || output.source.interval === '1d'))),
  'daily candle output required',
);
const batch = !Object.hasOwn(output.source, 'interval');
if (batch) {
  if (emptyError) assertSafeError(output.error);
  else
    requireInput(!Object.hasOwn(output, 'error'), 'candle batch with rows must not have an error');
}
const rows = batch ? output.data : [{ ...output, symbol: output.source.symbol }];
requireInput(emptyError || rows.length > 0, 'daily candle batch requires at least one symbol row');
if (batch && !emptyError) {
  const states = rows.map((row) => row?.status);
  requireInput(
    states.every((status) => ['success', 'partial', 'error', 'not_queried'].includes(status)),
    'daily candle batch row status required',
  );
  const expected = states.every((status) => status === 'success')
    ? 'success'
    : states.some((status) => status === 'success' || status === 'partial')
      ? 'partial'
      : 'error';
  requireInput(output.status === expected, 'daily candle batch status must match its rows');
}
const data = rows.map((row) => {
  if (row.status === 'error') assertSafeError(row.error);
  else
    requireInput(
      !Object.hasOwn(row, 'error'),
      'candle row must not have an error unless it failed',
    );
  if (row.status === 'not_queried')
    requireInput(typeof row.reason === 'string' && row.reason.trim(), 'batch stop reason required');
  if (row.status === 'error' || row.status === 'not_queried')
    requireInput(
      Array.isArray(row.data) && row.data.length === 0,
      'failed or unqueried row must have empty data',
    );
  const usable = row.status === 'success' || row.status === 'partial';
  if (usable)
    requireInput(
      typeof row.symbol === 'string' && symbolPattern.test(row.symbol),
      'daily candle symbol required',
    );
  if (batch && usable)
    requireInput(
      row.source?.symbol === row.symbol &&
        row.source.endpoint === '/api/v1/candles' &&
        row.source.interval === '1d',
      'batch item must match its daily candle source',
    );
  requireInput(row.source != null, 'daily candle row source required');
  const knownMarket =
    usMarkets.has(row.source.market) && row.source.dateTimeZone === 'America/New_York';
  requireInput(Array.isArray(row.data), 'CLI data must be an array');
  const bars = row.data.map((bar) => {
    requireInput(
      record(bar) && typeof bar.currency === 'string' && bar.currency.trim(),
      'currency must be a nonempty string',
    );
    requireInput(decimal(bar.closePrice), 'closePrice must be a decimal string');
    requireInput(decimal(bar.volume), 'volume must be a decimal string');
    requireInput(Number(bar.closePrice) >= 0, 'closePrice must be nonnegative');
    requireInput(Number(bar.volume) >= 0, 'volume must be nonnegative');
    requireInput(validTime(bar.timestamp), 'timestamp must be valid');
    const tradeDate = knownMarket ? tradeDateFormat.format(new Date(bar.timestamp)) : null;
    return {
      timestamp: bar.timestamp,
      tradeDate,
      closePrice: bar.closePrice,
      volume: bar.volume,
      currency: bar.currency,
    };
  });
  return {
    symbol: row.symbol,
    status: row.status,
    retrievedAt: batch ? row.retrievedAt : undefined,
    source: row.source,
    ...(Object.hasOwn(row, 'summary') ? { summary: row.summary } : {}),
    ...(row.omissions ? { omissions: row.omissions } : {}),
    ...(row.page ? { page: row.page } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
    tradeDateUnavailableReason:
      usable && bars.length && !knownMarket ? 'market_timezone_unconfirmed' : null,
    bars,
    analysis:
      usable && bars.length
        ? {
            ...closeChange(bars),
            totalVolume: bars.reduce((total, bar) => total + Number(bar.volume), 0),
          }
        : null,
  };
});
process.stdout.write(
  `${JSON.stringify({
    status: output.status,
    retrievedAt: output.retrievedAt,
    data,
    ...(output.error ? { error: output.error } : {}),
  })}\n`,
);
