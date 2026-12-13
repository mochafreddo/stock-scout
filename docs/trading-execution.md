# 합성 주문 회차 검증

[실행 모듈](../scripts/trading-execution.ts)의 `executeTradingSession(plan, owner)`는 합성 계좌와 합성 시계로 한 미국 거래일의 주문을 판정한다. [테스트 도우미](../tests/trading-execution-fixture.mjs)는 메모리에서 회차를 선점하고 [테스트 전용 실행기](../tests/toss-mock-order.mjs)로 루프백 서버에만 전송한다. 공개 조회 CLI에는 제출 기능이 없다.

저장소 루트에서 다음 명령으로 [주문 검사](../tests/trading-execution.test.mjs)를 실행할 수 있다.

```sh
node scripts/test-preflight.ts && node --test tests/trading-execution.test.mjs
```

## 입력과 판정

- `ExecutionPlan`은 [고정 전략](trading-strategy.md), 해당 계좌·버전·초기 자금의 위험 범위와 [거래일 재현 자료](trading-replay.md)를 묶는다. 회차 시작 시점에 확인한 완료 일봉 신호만 처리한다. 매도 후 점수와 상장 식별자 순으로 매수를 검토한다. 이미 놓친 신호나 보류한 주문은 이번 회차에서 다시 시도하지 않는다.
- `refresh(listingId)`는 해당 주문 직전의 `ExecutionCheck`를 반환한다. 합성 시계 값과 세션 조회 시각, 거래 조건 확인 시각, 계좌 각 항목의 기준 시각은 같은 문자열이다. 가격·호가는 원천 시각과 이용 가능 시각을 따로 확인한다. 계좌 한도와 소수점 허용 여부도 현재 주문에 해당해야 한다. [호출 예산](trading-data-access.md)의 `requiredRequests`는 제출을 포함한 남은 요청 수이고 `otherRequests`는 남은 구간의 다른 작업 예약 수다. 합성 예제는 조회 자료가 이미 준비됐다고 가정한다.
- `risk`는 현 거래일의 위험 입력과 그날을 포함해 저장한 [위험 기록](../scripts/trading-risk.ts)이다. 마지막 날을 재계산해 계좌 대조 결과의 평가액과 비교한다. `reduce_only`는 사전 승인된 상장 식별자와 수량이 일치하고 위험 축소 근거가 있는 청산 신호만 허용한다. `stopped`는 모든 제출을 막는다.
- 결과에는 상장 식별자별 접수 상태 또는 보류 사유가 남는다. 정상 무신호이면 빈 배열이다. 같은 회차에서 앞선 주문의 접수 여부가 불명확하거나 새 계좌 자료에서 해당 주문을 정확히 대조할 수 없으면 후속 매수를 보류한다. 빈 목록만으로 체결이나 예약 해제를 가정하지 않는다.

## 계좌별 실행 주체의 책임

[중복 방지와 복구](https://github.com/mochafreddo/stock-scout/issues/524)를 담당하는 실행 주체가 계좌와 미국 거래일로 구성한 `sessionKey`를 `claimSession`에서 한 번만 선점한다. `recordAttempt`는 `ExecutionAttempt`의 전략 버전, 신호일, 상장 식별자, 주문 수량 또는 금액과 수수료, `clientOrderId`를 전송 전에 기록한다. 기록 실패 시 제출하지 않는다. `submit`은 한 번만 전송하고 접수 결과를 다음 조회 전에 반영한다. 응답을 잃으면 예약과 확인 필요 상태를 유지한다. [취소와 체결 대조](https://github.com/mochafreddo/stock-scout/issues/525)는 같은 기록의 계좌, 매수 의도와 접수된 `orderId`를 사용하며 일반 주문 회차와 별도로 처리한다.

[중지 제어](https://github.com/mochafreddo/stock-scout/issues/526)와 주문 실행은 기록부터 전송까지 같은 잠금을 사용해야 한다. `authorize`는 기록 직후 현재 제어 상태와 해당 시도의 유효성을 동기적으로 확인한다. 직후 합성 시계가 달라져도 전송을 보류한다. 메모리 예제는 프로세스 간 잠금, 강제 종료 후 복구, 영속 기록의 신뢰성, 실제 시세·계좌 조회 시간이나 실주문을 검증하지 않는다.

## 합성 주문 기록과 재시작

[계좌별 실행 모듈](../scripts/trading-order-owner.ts)은 공개 CLI와 분리돼 있다. [프로세스 검사](../tests/trading-order-owner.test.mjs)는 실제 계좌 대신 합성 입력과 루프백 주문 실행기를 사용한다.

```sh
node scripts/test-preflight.ts && node --test tests/trading-order-owner.test.mjs
```

- `initializeTradingOwner(directory, scope, journal)`로 새 합성 계좌의 위험 이력을 한 번 등록한다. 모든 실행기는 저장소 밖의 같은 소유자 전용 디렉터리와 동일한 계좌 식별자를 사용한다. 계좌 하나에 SQLite 파일 하나를 두며, 기존 파일을 덮어쓰지 않는다. 재시작 시 파일이 없거나 손상됐으면 새로 초기화하지 않는다. 체크섬은 손상 검사용이며 정상 파일 전체를 과거 판본으로 바꾼 경우까지 식별하지는 못한다.
- `runTradingOwner(directory, plan, snapshot, io)`는 현재 계좌를 먼저 대조한 뒤 `executeTradingSession`을 호출한다. `io`는 합성 시계, 주문 직전 조회, 동기식 최종 승인과 재시도 없는 루프백 제출을 제공한다. 회차 선점과 전송 시도는 실행 모듈만 기록한다. 조회 중에는 잠금을 놓고, 조회 후 잠금을 다시 얻어 현재 회차·잔액·위험 이력을 확인한다. 계좌별 잠금은 전송 시도를 저장한 뒤 최종 승인과 제출 결과 기록까지 유지한다. 후속 중지·취소 처리도 같은 파일과 잠금을 사용한다. 잠금을 얻지 못한 상태에서 중지를 적용했다고 표시하지 않는다.
- `reconcileTradingOwner(directory, scope, snapshot, now)`는 주문 없이 대조하고 `readTradingOwner(directory, scope)`는 저장한 상태만 반환한다. 둘 다 내부용이다. `journal`은 입출고와 손실 이력을, `attempts`는 의도·배정·중복 방지 키와 접수 결과를 담는다. 계좌와 상장 종목, 접수번호, 수량·금액, 수수료, 누적 체결, 보유와 매도 권한, 통화별 총현금·가용액을 확인한다. 매수 가능 금액에서 이미 차감된 자체 주문의 예약은 한 번만 반영한다.
- 전송 전에 저장한 `acceptance_unknown`은 응답을 잃거나 실행기가 종료돼도 남는다. `immediateNotification`이 `broker_confirmation_required`이면 사용자가 증권사 기록에서 접수 여부를 확인해야 한다. 빈 조회, 비슷한 주문, 10분 경과로 예약을 해제하거나 재전송하지 않는다. 전송 직전 거부가 확정되면 `not_sent`로 기록하고 회차를 소진한다.
- `reconciliation_required`는 계좌 대조가 필요하다는 즉시 알림 사유다. 현재 자동 대조는 체결 전의 정확한 접수 기록까지만 인정한다. 체결·취소나 수동 거래로 잔액이 달라진 경우에는 추가 근거를 대조할 때까지 새 주문을 보류한다. 이 단계에는 사용자 확인 처리, 알림 전송, 실계좌 연결이 없다.
