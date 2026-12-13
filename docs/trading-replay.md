# 과거 거래일의 자료 재현

[거래일 재현 모듈](../scripts/trading-replay.ts)의 `replayTradingHistory(request, load)`는 후속 전략이 특정 거래일의 기준 시각에 이용할 수 있었던 자료와 누락 사유를 읽는 로컬 함수입니다. `TradingReplayRequest`, `TradingReplayEvidence`, `TradingReplayFrame`을 함께 내보냅니다. [구현 이슈 #516](https://github.com/mochafreddo/stock-scout/issues/516)

## 입력과 자료 이용 근거

- `through`에 탐색 목표의 마지막 미국 거래일을, `cutoffs`에 검증할 각 미국 거래일 `date`와 타임존이 포함된 `asOf`를 지정하세요. 날짜마다 기준 시각을 하나씩 지정합니다.
- `evidence`에는 이 호출에서 사용하는 전체 자료의 목적별 접근·가공·자료 범위 확인 결과를 전달하세요. 자료를 보관할 계획이면 `retentionDays`도 지정하세요. 하나라도 허용 근거가 부족하면 `held`와 근거별 사유를 반환하고 `load`를 호출하지 않습니다. 모듈은 자료를 메모리에서만 처리하며 파일 쓰기와 전송을 수행하지 않습니다. 호출자가 입력의 승인 범위와 기존 보관 기한을 확인합니다. [자료 이용 기준](trading-data-access.md#목적별-근거)
- `load`는 승인된 자료에서 만든 `{ days, disclosures }`를 동기적으로 반환합니다. 각 날짜의 `listing.markets`, `calendar`, `candlePages`는 목록·일정·일봉 검사가 받는 구조를 사용합니다. `listing.basis`는 같은 거래일에 확보한 목록임을 입증할 때 `point_in_time`으로 표시하세요. 해당 날짜의 종목군, 상장 식별 및 120일 이력을 기존 검사 함수가 대조합니다. [종목군 모듈](../scripts/trading-universe.ts)
- `prices`, `quotes`, `conditions`, `dailyOpens`는 `symbol`, `market`, `isinCode`가 일치하는 항목만 사용합니다. `source`로 근거를 식별하고 `availableAt`에 그 자료를 사용할 수 있게 된 시각을 넣으세요. 가격과 호가에는 별도의 원천 시각 `sourceTime`, 출처에서 확인한 `session`, `currency`가 필요합니다. 거래 조건에는 매수·매도 가능 여부와 실제 접수 마감 시각 `orderableUntil`이 필요합니다. 일정만으로 개별 시세의 원천 세션을 부여하지 마세요.
- `disclosures`에는 확인한 범위의 `filingId`, `revisionId`, `source`, `availableAt`을 전달하세요. 정정판은 공개 또는 이용 가능 시각 이후부터 선택합니다. 확인한 범위에 공시가 없으면 빈 배열을, 자료가 없으면 해당 필드를 생략하세요. `sampleUse`는 전략 후보 선정이나 수정에 쓴 날에 `exploration`을, 사용 이력에 근거가 있는 독립 표본에 `untouched`를 표시하세요.

## 결과 사용

`replayed`의 `frames`에서 `listings[].eligibility`로 종목 적격성을, `bars`로 확인된 이전 완료 일봉을 확인하세요. `execution`은 정규장 개장 15분 후부터 20분 직전까지 가격·호가·접수 조건의 근거가 확보된 경우에 제공됩니다. `dailyOpen`은 기준 시각 전에 이용 가능했던 일봉 시가가 있는 탐색 경로입니다. 전략의 가격 최신성·유동성·호가 제한과 체결 규칙은 후속 평가에서 적용하세요.

독립 검증에는 `coverage: 'independent'`인 프레임을 사용하세요. `exploratory`에는 증거가 일부 확보된 날의 누락 사유가 포함됩니다. `missing`은 해당 날짜에서 재현에 필요한 자료를 확보하지 못했음을 뜻합니다. `coverage.fiveYears`와 `coverage.recentThreeYears`는 각각 시작일 제외, 끝일 포함 구간의 관측 날짜·독립 검증 가능일·탐색일·누락일을 표시합니다. `unconfirmedUniverseDates`는 과거 종목군과 생존 편향이 미해결인 날입니다. 집계는 요청한 `cutoffs`를 기준으로 하므로 전체 거래일을 평가하려면 그 목록을 입력해야 합니다.

실제 장기 보관 권한, 과거 전체 종목군, 주문 가능 시각의 호가·세션 및 5년 자료 확보 범위는 확인이 필요합니다. [합성 검사](../tests/trading-replay.test.mjs)는 저장소 루트에서 `node --test tests/trading-replay.test.mjs`로 실행하세요.
