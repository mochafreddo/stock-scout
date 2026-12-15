# 완료 일봉으로 네 전략 후보 비교하기

[전략 모듈](../scripts/trading-strategy.ts)은 같은 미국 거래일의 종목군으로 눌림목 스윙과 중기 돌파를 비교합니다. 각 규칙에 상대 모멘텀을 적용하거나 제외합니다. 아래 수치는 [#518](https://github.com/mochafreddo/stock-scout/issues/518)의 **합성 연구 가설**입니다. 이 함수들은 계좌를 조회하거나 주문하지 않습니다. 전략의 성과 검증, 채택과 실주문 활성화에는 각각 별도 절차가 필요합니다.

## 실행 예제

저장소 루트에서 아래 명령을 실행하세요. [합성 예제](../tests/trading-strategy.test.mjs)는 시장별 목록, 달력, 두 페이지의 일봉과 주문 시점 근거로 [과거 거래일을 재현](trading-replay.md)하고 네 후보의 신호를 [모의 자금 배정](../scripts/trading-portfolio.ts)까지 연결합니다.

```sh
node --test --test-name-pattern='replay through ranked allocation' tests/trading-strategy.test.mjs
```

예제에서 상대 모멘텀을 적용하면 돌파 후보 중 NYSE:G가 빠집니다. 동점인 NYSE:A가 NYSE:B보다 먼저 배정됩니다. 첫 순위 NYSE:C에는 1,000달러 중 160달러를 배정하고 수수료 0.08달러를 따로 반영합니다. 청산 후보 NYSE:E:US1234567890은 보유 여부나 매도 가능 수량을 뜻하지 않습니다.

## 검증 전에 고정할 입력

`TradingStrategyPlan`에 검증 기간과 판정일, 평가 유형, 탐색·선정·수정에 사용한 구간을 기입하세요. [실험 이력](trading-research.md)의 실험 ID와 사용한 자료의 미국 거래일 범위를 연결합니다. 기간은 양 끝을 포함합니다. 각 실험의 사용 구간을 하나로 묶고 이전 버전에서 이어받은 구간도 포함하세요. 사용 이력이 없다고 확인했을 때만 빈 배열을 사용하세요.

```js
import { allocatePortfolio } from './scripts/trading-portfolio.ts';
import { replayTradingHistory } from './scripts/trading-replay.ts';
import {
  compareTradingStrategies,
  evaluateTradingStrategy,
  freezeTradingStrategies,
} from './scripts/trading-strategy.ts';

const plan = {
  from: '2025-01-01',
  through: '2026-03-31',
  decisionDates: ['2025-12-31', '2026-03-31'],
  evaluation: 'return_improvement',
  research: [{ experimentId: 'trial-1', from: '2023-01-01', through: '2024-01-31' }],
};
const candidates = freezeTradingStrategies(plan);

function compareDay(request, load, account) {
  const replay = replayTradingHistory(request, load);
  if (replay.status === 'held') return replay;
  const [frame] = replay.frames;
  const comparison = compareTradingStrategies(plan, frame);
  const result = evaluateTradingStrategy(candidates[3], frame);
  const allocation = allocatePortfolio(account, result.buySignals, BigInt(result.strategy.feeBps));
  return { comparison, result, allocation };
}
```

위 함수에는 한 거래일의 요청과 허용된 자료를 읽는 함수, 대조를 끝낸 모의 계좌를 전달하세요. 네 번째 후보를 고른 것은 호출 예시입니다. 여러 날을 검증할 때는 고정한 후보별로 모의 계좌를 분리하세요.

- `freezeTradingStrategies`는 눌림목 제외·적용, 돌파 제외·적용 순서로 네 개의 불변 `TradingStrategy`를 반환합니다. 평가 유형은 수익 개선형 `return_improvement` 또는 위험 감소형 `risk_reduction`입니다. 첫 판정일 뒤에는 매 분기 말일을 빠짐없이 지정하고 마지막 날짜를 `through`와 맞추세요.
- `version`은 규칙 판본, 매개변수, 검증 일정과 연구 이력을 포함한 후보의 SHA-256입니다. 허용된 범위에서 후보 전체와 실험 이력을 함께 보관하세요. `evaluateTradingStrategy`는 JSON으로 복원한 후보도 다시 대조합니다. 산식이 바뀌면 코드의 `revision`을 올리세요. 해시만으로 사전 등록 시각이나 누락한 실험을 입증할 수는 없습니다.
- `compareTradingStrategies`는 한 프레임을 네 후보에 공통으로 적용합니다. `TradingStrategyResult.independent`가 참인 날만 독립 근거로 넘기세요. 탐색과 검증 구간이 겹치면 후보 생성을 거부합니다. 검증 기간 밖의 날, 사용 이력이 있는 일봉을 포함한 날, 재현 근거가 부족하거나 탐색에 사용한 날은 `reasons`에 사유를 남깁니다. 이 표시는 기간·거래 수 충족이나 성과 합격을 보장하지 않습니다.

## 신호와 보류 사유 읽기

- 당시 적격 미국 보통주와 주식형 ETF의 이전 완료 일봉 120개를 사용합니다. 완료 여부는 재현 모듈이 확인한 정규장 마감과 자료 확보 시각을 따릅니다. 공급자의 최종 확정은 별도 근거가 필요합니다. 실시간 AI 의견과 당일 시가는 신호에 사용하지 않습니다.
- 최근 완료일을 기준으로 눌림목은 직전 종가가 60거래일 전보다 높고 이틀 전보다 낮은 상태에서 최근 종가가 직전 종가를 넘을 때 진입합니다. 돌파는 최근 종가가 그 전 55거래일 최고 종가를 넘을 때 진입합니다. 두 전략 모두 그 전 10거래일 최저 종가를 밑돌면 청산 신호를 냅니다. 기간은 각각 `trendDays`, `breakoutDays`, `exitDays`입니다.
- 진입에는 최근 20일의 종가와 거래량을 곱한 값의 평균이 `minimumTurnoverUsd` 이상이어야 합니다. 기본값은 100만 달러입니다. 상대 모멘텀을 적용하면 유동성 기준을 통과한 종목 중 60거래일(`momentumDays`) 수익률 상위 절반만 남깁니다. 인원은 올림하고 경계 동점은 모두 포함합니다. 단일 종목도 포함합니다. 다른 후보의 자료가 빠져 상위 절반에 들지 확정할 수 없는 종목은 `MOMENTUM_UNCONFIRMED`로 배정을 보류합니다. 부적격으로 확인된 종목은 순위에서 제외합니다.
- `decisions`에서 `signal`과 `reason`을 확인하세요. 진입은 `entry`, 청산은 `exit`, 정상 무신호는 `none`, 부적격으로 확인된 종목은 `excluded`, 근거가 부족해 판정할 수 없는 종목은 `unavailable`입니다. `signalDate`와 `referenceClose`는 사용한 완료 일봉의 날짜와 종가입니다.
- 다음 정규장 개장 15분 후부터 20분 직전까지의 근거를 확인합니다. 가격·호가의 원천 시각이 30초(`maxAgeSeconds`)를 넘거나, 종가 대비 가격 변동 절댓값이 300bp(`maxPriceMoveBps`)를 넘거나, 매수호가 대비 매도·매수호가 차이가 30bp(`maxSpreadBps`)를 넘으면 보류합니다. `hold`가 있으면 신호만 남기고 배정에서 제외합니다.
- `buySignals`의 점수는 직전 종가 또는 돌파 기준 종가 대비 상승률에서 1bp 미만을 버린 값입니다. 점수 내림차순, 상장 식별자 오름차순으로 배정합니다. 최대 5종목, 목표 16%, 종목 상한 20%, 현금 최소 20%를 적용합니다. 기본 편도 수수료는 5bp(`feeBps`), 기본·불리한 편도 슬리피지는 각각 10bp와 30bp입니다. 후속 모의 체결에서 비용과 슬리피지를 구분하세요.
- `sellListingIds`는 시장·심볼과 확인된 ISIN을 콜론으로 연결합니다. [계좌 대조 결과](../scripts/trading-account.ts)에서 동일 식별자의 매도 허용 수량과 예약 잔량을 확인하세요. 매도 권한과 주문 직전의 가격·호가·위험 재확인은 후속 실행 단계가 담당합니다.

## 세 시장 보통주 버전 검증하기

[세 시장 검증 결정](https://github.com/mochafreddo/stock-scout/issues/539)에 따라 `TradingStrategyPlan.universe`에 `us_three_market_common_120`을 지정하세요. 네 시장 보통주 버전은 `us_common_120`으로 유지합니다. 두 버전은 전략 식별자와 검증 이력을 따로 관리합니다. 일일 조사 설정에도 해당 버전 식별자를 포함하세요.

동명 심볼을 확인하려면 US_ETC를 포함한 네 시장 목록이 모두 필요합니다. 신규·추가 매수 순위에는 NYSE·NASDAQ·AMEX 보통주만 넣습니다. 공통 120거래일과 기존 유동성 기준을 적용하고, 미확인 자료가 순위나 배정을 바꿀 수 있으면 해당 매수를 보류합니다. US_ETC 보유분의 매도 판단에 필요한 일봉은 매수 조사와 분리해 조회하세요. 매수 조사 마감 뒤 들어온 자료가 두 용도에 섞여 있으면 매수를 보류합니다.

기존 US_ETC 보유분은 평가액, 위험, 자금과 보유 종목 수 한도에 계속 반영합니다. 시장 범위 변경만으로 매도하지 않으며, 매도 신호·권한과 실행 근거가 확인돼야 매도할 수 있습니다. 적격성이 확인된 비교용 ETF는 매수 순위에서 제외하고 기준 성과 계산에 사용합니다.

같은 기간·자금·비용으로 일봉 확보율, 미확인 종목 수, 조사 시간과 호출 수, 매수 보류 빈도, 후보 수와 순위·배정 변화, 비용 차감 수익률과 최대 낙폭을 비교하세요. 네 시장 성과가 미확인이면 우열 판단을 보류합니다. 최초 채택에는 독립 검증·전진 모의 운용과 기준시장 비교가 필요하고, 기존 전략 교체에는 현행 전략과의 비교 및 교체 비용도 필요합니다. [판정과 사용자 승인](trading-adjudication.md)은 표본 검증과 별개입니다.
