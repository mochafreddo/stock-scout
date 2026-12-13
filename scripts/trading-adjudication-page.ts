import type { readTradingAdjudication } from './trading-adjudication.ts';
import { escapeText, page } from './trading-console-page.ts';

type Review = ReturnType<typeof readTradingAdjudication>;
const reasons: Record<Review['results'][number]['reason'], string> = {
  scheduled: '판정일 전',
  evidence: '필수 근거 미확인',
  period: '기간 부족',
  sample: '완결 거래 부족',
  performance: '성과 기준 미달',
  qualified: '성과 기준 충족',
  forward_loss: '전진 운용 손실 20% 이상',
  scenario_loss: '검증 경로 손실 20% 이상',
};
const labels: Record<string, string> = {
  base: '기본',
  slippage: '편도 0.30%',
  buyMiss: '매수 미체결',
  buyHalf: '매수 절반',
  sellMiss: '매도 미체결',
  sellHalf: '매도 절반',
};
const decisions = { adopt: '채택', replace: '교체', discard: '폐기' };
const outcomes = { held: '보류', rejected: '탈락', passed: '합격' };

export function tradingAdjudicationPage(review: Review, accountLabel: string) {
  const { history, results, adopted, revision } = review;
  const candidates = results
    .map((result) => {
      const version = escapeText(result.version);
      const active = adopted === result.version;
      const past = history.some((d) => d.version === result.version);
      const action = review.actions.get(result.version);
      const form = action
        ? `<form method="post" action="/adjudication">
    <input type="hidden" name="revision" value="${revision}">
    <input type="hidden" name="version" value="${version}">
    ${active ? '<label>폐기 사유<input name="reason" required maxlength="200"></label>' : ''}
    <button name="action" value="${action}">이 버전 ${decisions[action]}</button></form>`
        : '';
      const paths = Object.entries(result.paths ?? {})
        .map(([name, path]) => {
          const comparisons = [path.againstBenchmark, path.againstIncumbent]
            .map((ref, i) =>
              ref
                ? `<p>${i ? '기존 전략' : 'ETF'} 대비 초과 수익률 ${ref.excessCagrPoints.toFixed(4)}%p · 낙폭 축소 ${ref.drawdownReductionPoints.toFixed(4)}%p</p>`
                : '',
            )
            .join('');
          return `<li>${labels[name]}${result.failedPaths?.some((key) => name === key) ? ' · 미달' : ''}${comparisons}</li>`;
        })
        .join('');
      return `<section><h2>${outcomes[result.status]} · ${reasons[result.reason]}</h2>
      <p>${active ? '채택 중' : past ? '사용 종료' : '후보'} · ${version}</p>
      <p>${result.evaluation === 'return_improvement' ? '수익 개선형' : '위험 감소형'}</p>
      ${result.incumbentVersion ? `<p>비교 버전 ${escapeText(result.incumbentVersion)} · 교체 비용 ${result.replacementCostUsdCents} USD 센트</p>` : ''}
      <p>판정일 ${result.asOf ?? '미정'} · 다음 심사 ${result.nextDecision ?? '예정 없음'}</p>
      <p>독립 검증 ${result.from ?? '미확인'}부터 ${result.trades ?? 0}건 · 전진 ${result.forwardFrom ?? '미확인'}부터 ${result.forwardTrades ?? 0}건</p>
      ${result.lossPaths?.map((key) => labels[key]).join(', ') ?? ''}
      <ul>${paths}</ul>${form}</section>`;
    })
    .join('');
  const log = history
    .map(
      (d) =>
        `<li>${d.at} · ${decisions[d.action]} · ${escapeText(d.version)} ${escapeText(d.reason)}</li>`,
    )
    .join('');
  return page(`<div class="hero"><p>${escapeText(accountLabel)} · 합성 검증</p><h1>전략 판정</h1><p>실주문 꺼짐</p></div>
    <a href="/">운용 현황</a>${candidates}<section><h2>선택 이력</h2><ul>${log}</ul></section>`);
}
