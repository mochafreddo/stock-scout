# 과거 거래일의 자료 재현

[거래일 재현 모듈](../scripts/trading-replay.ts)의 `replayTradingHistory(request, load)`는 후속 전략이 특정 거래일의 기준 시각에 이용할 수 있었던 자료와 누락 사유를 읽는 로컬 함수입니다. `TradingReplayRequest`, `TradingReplayEvidence`, `TradingReplayFrame`을 함께 내보냅니다. [구현 이슈 #516](https://github.com/mochafreddo/stock-scout/issues/516)

## 입력과 자료 이용 근거

[개인용 시장 자료 연구 결정](adr/0028-personal-market-data-research.md)에 따라 저장 없이 분석한다면 실제 조회 승인을 받은 범위에서 토스증권 사전 문의 없이 진행할 수 있습니다. 이미 저장한 자료를 읽을 때는 원본의 보관 근거와 기한도 확인하세요.

- `through`에 탐색 목표의 마지막 미국 거래일을, `cutoffs`에 검증할 각 미국 거래일 `date`와 타임존이 포함된 `asOf`를 지정하세요. 날짜마다 기준 시각을 하나씩 지정합니다.
- `evidence`에는 이 호출에서 사용하는 전체 자료의 목적별 접근·가공·자료 범위 확인 결과를 전달하세요. 자료를 보관할 계획이면 `retentionDays`도 지정하세요. 하나라도 허용 근거가 부족하면 `held`와 근거별 사유를 반환하고 `load`를 호출하지 않습니다. 모듈은 자료를 메모리에서만 처리하며 파일 쓰기와 전송을 수행하지 않습니다. 호출자가 입력의 승인 범위와 기존 보관 기한을 확인합니다. [자료 이용 기준](trading-data-access.md#목적별-근거)
- `load`는 승인된 자료에서 만든 `{ days, disclosures }`를 동기적으로 반환합니다. 각 날짜의 `listing.markets`, `calendar`, `candlePages`는 목록·일정·일봉 검사가 받는 구조를 사용합니다. `listing.basis`는 같은 거래일에 확보한 목록임을 입증할 때 `point_in_time`으로 표시하세요. 해당 날짜의 종목군, 상장 식별 및 120일 이력을 기존 검사 함수가 대조합니다. [종목군 모듈](../scripts/trading-universe.ts)
- `prices`, `quotes`, `conditions`, `dailyOpens`는 `symbol`, `market`, `isinCode`가 일치하는 항목만 사용합니다. `source`로 근거를 식별하고 `availableAt`에 그 자료를 사용할 수 있게 된 시각을 넣으세요. 가격과 호가에는 별도의 원천 시각 `sourceTime`, 출처에서 확인한 `session`, `currency`가 필요합니다. 거래 조건에는 매수·매도 가능 여부와 실제 접수 마감 시각 `orderableUntil`이 필요합니다. 일정만으로 개별 시세의 원천 세션을 부여하지 마세요. 일봉 시가의 이용 가능 시각은 미국 동부 시간으로 해당 거래일이어야 하며, 정규장 개장 시각이 확인되면 그 시각부터 인정합니다.
- `disclosures`에는 확인한 범위의 `filingId`, `revisionId`, `source`, `availableAt`을 전달하세요. 정정판은 공개 또는 이용 가능 시각 이후부터 선택합니다. 확인한 범위에 공시가 없으면 빈 배열을, 자료가 없으면 해당 필드를 생략하세요. `sampleUse`는 전략 후보 선정이나 수정에 쓴 날에 `exploration`을, 사용 이력에 근거가 있는 독립 표본에 `untouched`를 표시하세요.

## 결과 사용

`replayed`의 `frames`에서 `listings[].eligibility`로 종목 적격성을, `bars`로 확인된 이전 완료 일봉을 확인하세요. `execution`은 정규장 개장 15분 후부터 20분 직전까지 가격·호가·접수 조건의 근거가 확보된 경우에 제공됩니다. `dailyOpen`은 기준 시각 전에 이용 가능했던 일봉 시가가 있는 탐색 경로입니다. 전략의 가격 최신성·유동성·호가 제한과 체결 규칙은 후속 평가에서 적용하세요.

독립 검증에는 `coverage: 'independent'`인 프레임을 사용하세요. `exploratory`에는 증거가 일부 확보된 날의 누락 사유가 포함됩니다. `missing`은 해당 날짜에서 재현에 필요한 자료를 확보하지 못했음을 뜻합니다. `coverage.fiveYears`와 `coverage.recentThreeYears`는 각각 시작일 제외, 끝일 포함 구간의 관측 날짜·독립 검증 가능일·탐색일·누락일을 표시합니다. `unconfirmedUniverseDates`는 과거 종목군과 생존 편향이 미해결인 날입니다. 집계는 요청한 `cutoffs`를 기준으로 하므로 전체 거래일을 평가하려면 그 목록을 입력해야 합니다.

실제 장기 보관 권한, 과거 전체 종목군, 주문 가능 시각의 호가·세션 및 5년 자료 확보 범위는 확인이 필요합니다. [합성 검사](../tests/trading-replay.test.mjs)는 저장소 루트에서 `node --test tests/trading-replay.test.mjs`로 실행하세요.

## 요청에서 빠진 거래일 확인하기

허용된 자료를 읽는 `load`의 반환값에 `coverageCalendar`를 추가하세요. 미국 시장 전체의 날짜별 `sessions` 결과를 휴장일도 포함해 하루 한 건씩 넣으세요. 종목별 일정은 사용할 수 없습니다. 미국 동부 시간으로 `through` 다음 날부터 조회한 결과는 제외합니다. 그 뒤에도 한 날짜에 결과가 여러 건 남거나 조회 시각·정규장 일정이 불명확하면 해당 날짜를 미확인으로 표시합니다. 이 달력은 누락 점검에만 쓰며 당시 전략이 사용한 일정·호가·종목군을 보완하지 않습니다.

```ts
const result = replayTradingHistory(request, load);
if (result.status === 'replayed') {
  console.log(result.coverage.calendarAudit);
} else {
  console.log(result.blockers);
}
```

달력을 생략하면 `calendarAudit`은 `null`입니다. 빈 배열을 넣으면 전체 구간의 일정이 미확인입니다. `fiveYears`와 `recentThreeYears`에서 다음 항목을 각각 확인하세요.

| 항목 | 해석 |
| --- | --- |
| `unconfirmedCalendarRanges` | 거래일인지 확인할 수 없는 날짜 범위입니다. 휴장일로 간주하지 마세요. |
| `missingCutoffDates` | 정규장이 열렸지만 요청 목록에 없는 날입니다. |
| `observedRanges` | 적격 종목 하나 이상에서 주문 시간대 가격 또는 일봉 시가를 확인한 연속 거래일 구간입니다. 양 끝을 포함하며 확인된 휴장일은 구간을 끊지 않습니다. |
| `missingMarketDataDates` | 정규장이 열렸지만 위 가격 근거가 없는 날입니다. 요청에서 빠진 거래일도 포함합니다. |
| `unconfirmedUniverseDates` | 당시 종목군이 확인되지 않아 생존 편향을 배제할 수 없는 거래일입니다. |
| `executionEvidenceDates` | 한 종목 이상에서 주문 시점의 가격·호가·세션·거래 조건을 함께 확인한 날입니다. |

가격을 관측한 구간만으로 전체 시장의 자료 확보나 독립 검증 적격성을 판단하지 마세요. 예를 들어 가격만 있고 호가가 없는 날은 관측 구간에 포함될 수 있습니다. 주문 근거와 독립 검증 여부는 각 프레임의 `listings[].execution`, `coverage`, `reasons`에서 확인하세요.
