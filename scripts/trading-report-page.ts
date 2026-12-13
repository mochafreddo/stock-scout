import { escapeText, page } from './trading-console-page.ts';
import type { TradingReport } from './trading-report.ts';

type Day = TradingReport['days'][number];
type Period = TradingReport['months'][number];

const dayStatus: Record<Day['status'], string> = {
  no_signal: '정상 무신호',
  missing_data: '판단 자료 누락',
  missed: '실행 시간 경과',
  paused: '일시 중지',
  held: '신호 발생 · 주문 보류',
  traded: '모의 체결',
  unfilled: '주문 미체결',
  risk_restricted: '위험 제한',
  interrupted: '회차 중단',
  account_missing: '계좌 장애 · 평가 자료 누락',
  reconciled: '계좌 장애 후 대사 완료',
  missing_record: '회차 기록 없음',
};

const accountStatus: Record<Day['account'], string> = {
  measured: '평가 확인',
  unavailable: '계좌 평가 불가',
  reconciled: '계좌 대사로 평가 보완',
  unknown: '계좌 상태 미확인',
};

const aiStatus: Record<Day['ai'], string> = {
  failed: 'AI 실패',
  completed: 'AI 완료',
  not_run: 'AI 미실행',
  unknown: 'AI 실행 기록 미확인',
};

const metricReason = {
  opening_unavailable: '시작 평가 미확인',
  valuations_incomplete: '기간 내 평가 누락',
  valuation_invalid: '평가값 검증 실패',
};

const alternativeReason = {
  source_unavailable: '대안 기록 미확인',
  scope_incomparable: '비교 기간·평가 시각·평가 유형·초기 자금 불일치',
  evidence_incomplete: '동일 기간의 관측 또는 평가 부족',
};

const decisionStatus = {
  entry: '매수 신호',
  exit: '매도 신호',
  none: '무신호',
  excluded: '대상 제외',
  unavailable: '판단 보류',
};

const fillStatus = { filled: '전량 체결', partial: '부분 체결', unfilled: '미체결' };

const reasonLabels: Record<string, string> = {
  DAY_EVIDENCE_MISSING: '거래일 판단 자료 누락',
  POINT_IN_TIME_UNIVERSE_UNCONFIRMED: '당시 종목군 미확인',
  DISCLOSURE_PROVENANCE_UNCONFIRMED: '공시 시점 근거 미확인',
  SESSION_PROVENANCE_UNCONFIRMED: '정규장 시간 미확인',
  ORDER_WINDOW_UNCONFIRMED: '주문 허용 시각 미확인',
  SAMPLE_NOT_INDEPENDENT: '독립 검증 자료 아님',
  LISTING_ELIGIBILITY_UNCONFIRMED: '종목 적격성 미확인',
  HOLDING_UNCONFIRMED: '보유 종목 자료 누락',
  EXECUTION_UNCONFIRMED: '시세·호가 또는 주문 조건 미확인',
  INELIGIBLE_TYPE: '거래 대상 외 종목 유형',
  INELIGIBLE_ETF: '거래 대상 외 ETF',
  HISTORY_UNCONFIRMED: '일봉 이력 미확인',
  STALE_MARKET: '시세 또는 호가가 오래됨',
  PRICE_MOVE: '기준가 대비 변동 한도 초과',
  SPREAD: '매수·매도 호가 차 한도 초과',
  no_trigger: '진입·청산 조건 미충족',
  breakout: '직전 고점 범위 돌파',
  pullback: '눌림목 반등',
  close_below_range: '종가가 청산 기준 하회',
  MOMENTUM_UNCONFIRMED: '상대 모멘텀 순위 미확인',
  relative_momentum: '상대 모멘텀 기준 미충족',
  liquidity: '거래대금 기준 미충족',
  buy_stop: '매수 중지',
  strategy_stop: '전략 중지',
  not_held: '매도할 보유분 없음',
  insufficient_usd: 'USD 매수 여력 부족',
  cash_floor: '최소 현금 비중 유지',
  listing_limit: '보유 종목 수 한도',
  listing_cap: '종목 비중 상한',
  target_reached: '종목 목표 비중 도달',
};

function reasonText(reason: string) {
  return Object.hasOwn(reasonLabels, reason) ? reasonLabels[reason] : `근거 코드 ${reason}`;
}

function row(label: string, value: string) {
  return `<div class="row"><dt>${label}</dt><dd>${escapeText(value)}</dd></div>`;
}

function list(items: string[], empty: string) {
  return items.length
    ? `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`
    : `<p>${empty}</p>`;
}

function money(value: string, scale: number, unit: string) {
  const amount = BigInt(value);
  const digits = (amount < 0n ? -amount : amount).toString().padStart(scale + 1, '0');
  const whole = BigInt(digits.slice(0, -scale)).toLocaleString('ko-KR');
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return `${amount < 0n ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}${unit}`;
}

function performance(result: Period['performance']) {
  if (result.status === 'unknown') return row('성과 미확인', metricReason[result.reason]);
  return (
    row('평가 구간', `${result.openingDate ?? '계획 시작'} ~ ${result.valuationThrough}`) +
    row('원화 수익률', `${(result.returnBps / 100).toFixed(2)}%`) +
    row('원화 최대 낙폭', `${(result.maxDrawdownBps / 100).toFixed(2)}%`) +
    row('입출금 제외 원화 손익', money(result.pnlKrwE4, 4, '원'))
  );
}

function periodRows(period: Period) {
  return (
    row('전진 관측 / 계획 거래일', `${period.observedDays} / ${period.plannedDays}일`) +
    row('관측된 완결 거래', `${period.completedTrades}건`)
  );
}

function heading(report: TradingReport, accountLabel: string, title: string) {
  return `<div class="hero"><p>전진 모의 운용</p><h1>${escapeText(title)}</h1>
    <p>${escapeText(accountLabel)} · ${escapeText(report.strategyVersion)}</p></div>`;
}

function quarterlyUsd(quarter: TradingReport['quarters'][number]) {
  function metrics(
    value: 'unknown' | { returnBps: number; maxDrawdownBps: number; listingId?: string },
  ) {
    if (value === 'unknown') return '미확인';
    const label = value.listingId ? `${value.listingId} · ` : '';
    return `${label}수익률 ${(value.returnBps / 100).toFixed(2)}% · 최대 낙폭 ${(value.maxDrawdownBps / 100).toFixed(2)}%`;
  }
  const { benchmark, usdPerformance } = quarter;
  return (
    row('비용 차감 후 USD 성과', metrics(usdPerformance)) +
    row('S&amp;P 500 추종 ETF', metrics(benchmark === 'unknown' ? benchmark : benchmark.sp500)) +
    row('Nasdaq-100 추종 ETF', metrics(benchmark === 'unknown' ? benchmark : benchmark.nasdaq100)) +
    row('USD 현금', metrics(benchmark === 'unknown' ? benchmark : benchmark.cash))
  );
}

export function reportPage(report: TradingReport, accountLabel: string) {
  const days = [...report.days]
    .reverse()
    .map(
      ({ date, status, ai }) =>
        `<a href="/reports/${date}">${date} · ${dayStatus[status]}</a>${ai === 'failed' ? ' · AI 실패' : ''}`,
    );
  const months = [...report.months]
    .reverse()
    .map(
      (month) =>
        `<section><h3>${month.period}</h3><dl>${periodRows(month)}${performance(month.performance)}</dl></section>`,
    );
  const quarters = [...report.quarters].reverse().map(
    (quarter) => `<section><h3>${quarter.period}</h3>
      <dl>${periodRows(quarter)}${performance(quarter.performance)}${quarterlyUsd(quarter)}</dl>
      ${list(
        quarter.alternatives.map((item) => {
          const version = escapeText(item.strategyVersion);
          if (item.status === 'unknown') return `${version} · ${alternativeReason[item.reason]}`;
          const cost = item.switchCost;
          const change = cost
            ? `교체 비용 ${money(cost.usdCents, 2, ' USD')} · 비용 차감 후 USD 수익률 차 ${(cost.netDifferenceBps / 100).toFixed(2)}%p`
            : '교체 비용 미확인';
          return `${version} · ${change} · 원화 수익률 차 ${(item.returnDifferenceBps / 100).toFixed(2)}%p · 최대 낙폭 차
            ${(item.drawdownDifferenceBps / 100).toFixed(2)}%p<dl>${performance(item.performance)}</dl>`;
        }),
        '비교할 대안 기록 미확인',
      )}
      <p class="note">USD 성과는 모의 체결 직후 기준입니다. 교체 비용은 대안의 마지막 평가액에서 한 번 차감합니다.</p>
    </section>`,
  );
  return page(`${heading(report, accountLabel, '운용 보고서')}<nav aria-label="상태 화면"><a href="/">운용 현황</a></nav>
    <section><h2>미국 거래일별 판단 근거</h2>${list(days, '열람 기간 내에 계획된 거래일이 없습니다.')}</section>
    <section><h2>월별 성과</h2>
      <p class="note">거래일별 원화 평가 기록을 사용합니다. 계획의 관측 범위와 실제 평가 구간을 각 항목에서 확인하세요.</p>
    </section>${months.join('')}
    <section><h2>분기별 대안 비교</h2><p class="note">대안에서 현재 전략의 성과를 뺀 차이입니다.</p></section>
    ${quarters.join('')}`);
}

export function reportDayPage(report: TradingReport, day: Day, accountLabel: string) {
  const { evidence } = day;
  const disposition = `<section><h2>회차 상태</h2><dl>
    ${row('운용 결과', dayStatus[day.status])}${row('계좌 상태', accountStatus[day.account])}
    ${row('AI 상태', aiStatus[day.ai])}
    ${evidence ? row('관측 시각', evidence.observedAt) : ''}
    ${evidence?.reconciledAt ? row('계좌 대사 시각', evidence.reconciledAt) : ''}
  </dl></section>`;
  const details = evidence
    ? `
    <section><h2>신호와 판단 근거</h2>
      ${list(
        evidence.reasons.map((reason) => escapeText(reasonText(reason))),
        '공통 보류 사유 기록 없음',
      )}
      ${list(
        evidence.decisions.map((item) =>
          escapeText(
            [
              item.listingId,
              decisionStatus[item.signal],
              item.signalDate,
              reasonText(item.reason),
              item.hold && reasonText(item.hold),
              item.referenceClose && `기준 종가 ${item.referenceClose} USD`,
            ]
              .filter(Boolean)
              .join(' · '),
          ),
        ),
        '종목별 판단 기록 없음',
      )}
    </section>
    <section><h2>배정, 주문과 체결</h2>
      ${list(
        evidence.excluded.map((item) =>
          escapeText(`${item.listingId} · 배정 제외 · ${reasonText(item.reason)}`),
        ),
        '배정 제외 기록 없음',
      )}
      ${list(
        evidence.orders.map((item) => {
          const buy = item.side === 'buy';
          const planned = buy
            ? money(item.plannedUsdCents ?? '0', 2, ' USD')
            : money(item.plannedQuantityMicros ?? '0', 6, '주');
          return escapeText(`${item.listingId} · ${buy ? '매수' : '매도'} · 계획 ${planned} ·
          ${fillStatus[item.status]} ${money(item.quantityMicros, 6, '주')} /
          ${money(item.amountUsdCents, 2, ' USD')} · 수수료 ${money(item.feeUsdCents, 2, ' USD')}`);
        }),
        '주문 기록 없음',
      )}
    </section>
    <section><h2>위험 제한</h2><dl>
      ${row('적용 단계', evidence.risk.stage === 0 ? '추가 제한 없음' : `${evidence.risk.stage}%`)}
      ${row('판정 당시 손실 단계', evidence.risk.measuredStage === null ? '미확인' : `${evidence.risk.measuredStage}%`)}
      ${row('위험 기준의 모의 매수 / 매도', `${evidence.risk.canBuy ? '가능' : '제한'} / ${evidence.risk.canSell ? '가능' : '제한'}`)}
      ${row('원화 손실액', evidence.risk.lossKrwE4 === null ? '미확인' : money(evidence.risk.lossKrwE4, 4, '원'))}
    </dl></section>
    <section><h2>계좌 평가와 보유</h2><dl>
      ${row('원화 순자산 (주문 전)', evidence.equityKrwE4 === null ? '미확인' : money(evidence.equityKrwE4, 4, '원'))}
      ${row('회차 종료 USD 현금', evidence.cashUsdCents === null ? '미확인' : money(evidence.cashUsdCents, 2, ' USD'))}
    </dl>${
      evidence.positions
        ? list(
            evidence.positions.map((item) =>
              escapeText(`${item.listingId} · ${money(item.quantityMicros, 6, '주')}`),
            ),
            '보유 없음',
          )
        : '<p>보유 미확인</p>'
    }</section>`
    : '';
  return page(
    `${heading(report, accountLabel, day.date)}<nav aria-label="보고서 목록"><a href="/reports">보고서 목록</a></nav>${disposition}${details}`,
  );
}

export function unavailableReportPage(reason: 'source' | 'scope' | 'date') {
  const message = {
    source: '보호된 전진 운용 기록을 읽을 수 없습니다.',
    scope: '현재 계좌와 전략 버전에서 열람할 수 있는 모의 보고서가 없습니다.',
    date: '열람 기간 내 이 날짜의 보고서가 없습니다.',
  };
  return page(
    `<section><h1>보고서 열람 불가</h1><p>${message[reason]}</p><a href="/">운용 현황</a></section>`,
  );
}
