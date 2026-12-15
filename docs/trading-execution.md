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
- `reconciliation_required`는 계좌 대조가 필요하다는 즉시 알림 사유다. 주문으로 설명되지 않는 잔액 변화나 수동 거래가 있으면 마지막 대조 기록과 예약을 보존하고 새 주문을 보류한다. 사용자 확인 처리와 알림 전송, 실계좌 연결은 포함하지 않는다.

## 부분 체결과 중지 시 취소

[합성 검사](../tests/trading-order-cancellation.test.mjs)는 계좌별 실행 모듈과 루프백 서버의 수신 기록을 대조한다. 공개 조회 CLI의 권한은 그대로다.

```sh
node scripts/test-preflight.ts && node --test tests/trading-order-cancellation.test.mjs
```

- `cancelStoppedTradingBuys(directory, scope, snapshot, io)`는 일반 주문 시간 밖에서도 실행한다. 계좌 잠금을 얻은 뒤 현재 자료를 대조하고 `io.stopReason`이 저장 상태의 사본에서 매수 중지(`buy_stop`), 전략 중단(`strategy_stop`), 긴급 중지(`emergency_stop`)를 확인할 때만 진행한다. 이 함수는 중지 자체를 설정하거나 해제하지 않는다.
- 프로그램의 접수번호와 일치하는 `PENDING` 또는 `PARTIAL_FILLED` 매수 중 `cancellable`이 참이고 `buyHold.remainingPrincipal`이 주문액에서 누적 체결액을 뺀 양수와 일치해야 한다. 전송 전에 `attempts[].cancellation`에 중지 사유·시각·잔액과 결과 미확인(`unknown`)을 저장한다. 저장 실패 시 전송하지 않는다. 거절·응답 유실·재시작 뒤에도 다시 취소하지 않는다. 수동 주문, 매도, 접수 여부 미확인 주문은 변경하지 않는다.
- `reconcileTradingOwner`는 `attempts[].progress`에 누적 수량, 체결액과 비용, 남은 예약을 기록한다. 체결액과 수수료·세금 합계는 센트 단위다. 진행 중인 매수의 `reservedUsdCents`는 잔여 원금과 미지급 비용의 합이다. 매도는 `reservedQuantity`만큼 주식을 계속 예약한다. 합성 계좌는 체결대금과 비용이 달러 총현금과 매수 가능 금액에 함께 반영되며, 매수 체결분은 접수번호를 `lotId`로 쓰는 자동 매입 내역으로 합산한다고 가정한다. 매도 시 처분 수량은 자동 매입분과 승인된 수동 매입분에서만 늘어날 수 있다.
- 취소 접수·장 마감·종료 목록이나 미체결 목록에서 사라졌다는 사실만으로 예약을 해제하지 않는다. 같은 시점의 합성 미체결 목록과 별도로 `snapshot.orderDetails`에 해당 계좌의 주문별 상세 응답을 넣는다. `FILLED`, `CANCELED`, `REJECTED`와 누적 수량·금액·수수료·세금, 실제 보유량과 현금이 모두 맞아야 종료로 확정한다. 취소 도중 추가 체결이 있으면 직전 대조 이후의 차이만 반영한다. 확정 후에는 해당 상세를 생략할 수 있다. 자동 정정과 잔량 재주문은 없다.
- 취소 가능 여부와 잔여 원금, 매입 내역과 비용은 합성 입력이다. 실제 공급자 자료에서 이 근거를 확보할 수 있는지는 확인하지 않았다.

## 중지와 장애 복구

[콘솔 제어](trading-console.md#합성-계좌-긴급-중지와-재개)는 주문 실행과 같은 디렉터리·계좌·전략 버전·초기 자금의 SQLite 기록을 사용한다. 별도 제어 파일을 두지 않는다. 제어 항목이 없는 이전 합성 기록은 자동 초기화하지 않는다. `TradingControlSource`는 이 범위와 합성 시계, 현재 계좌 자료를 읽는 `snapshot`, 재시도 없는 루프백 `cancel`을 제공한다.

- 같은 로그인 세션에서 승인 계좌와 전략이 그대로라면 위험 기록 갱신으로 제어 버전이 바뀌어도 기존 화면에서 긴급 중지를 한 번 요청할 수 있다. 재개와 손실 검토에는 최신 제어 버전이 필요하다. 중지 시 다음 대조가 필요하다는 상태까지 먼저 저장하고 잠금을 놓은 뒤 대조와 취소를 시도한다. 대조를 시작할 수 없으면 HTTP 202, 잠금이나 저장을 확인하지 못하면 503을 반환한다. 제어 변경 쓰기가 실패하면 같은 잠금 안에서 기존 제한과 기록 장애를 저장해 본다. 저장소 자체가 계속 쓰기를 거부하면 장애 기록도 남길 수 없으므로 중지가 저장됐다고 간주할 수 없다.
- 실행 중 조회 전후 제어 버전이 바뀌면 해당 주문을 보내지 않는다. 시도 기록, 동기식 최종 승인과 제출까지 계좌 잠금을 유지한다. 감독 연결과 인증은 실행기의 `authorize`에서 전송 직전에도 확인한다. 잠금 안의 콜백에서 같은 계좌를 다시 열지 않는다.
- 중지 중에도 `monitorTradingControl(source, riskDay?)`로 대조를 계속한다. 당일 위험 입력의 평가액을 현재 계좌와 대조하고 [위험 기록](../scripts/trading-risk.ts)을 갱신한다. 현금·증권 입출고 직전마다 고점과 손실 단계를 먼저 확인하고 이동액은 손익에서 제외한다. 같은 날 여러 번 평가해도 일별 수익률은 하나만 기록한다. 검토·승인은 이 입력으로 받지 않는다. 취소는 잠금 안에서 읽은 수동 중지와 손실 단계로 결정한다. 호출 측이 새 자료를 제공하고 감시 주기를 관리한다.
- 이전 미국 거래일이 `journal.pendingDate`에 남으면 `monitorTradingControl(source, today, { day, snapshot })` 또는 같은 인자의 `monitorTradingNotifications`로 가장 이른 누락일부터 보완한다. `day`에는 그 날짜의 계좌 평가와 입출고 내역을, `snapshot`에는 같은 계좌의 당시 시각이 기록된 합성 자료를 넣는다. 호출 시점의 위험 입력을 사용한다. 오늘의 `today`는 현재 계좌와 먼저 대조해 저장하므로 과거 보완 자료가 잘못돼도 확인한 장중 손실은 남는다. 오늘 자료로 과거 평가를 대신할 수 없다.
- 누락일 뒤에 확인한 평가액과 입출고 내역도 같은 계좌 기록에 보관한다. 같은 날에는 앞서 확인한 입출고를 순서대로 포함한 전체 내역을 제공한다. 내역이 달라지면 해당 날짜를 다시 확인한다. 누락을 해소하면 다음 미확인 날짜 전까지 장중 평가와 입출고를 시간순으로 한 번씩 반영한다. 재시작이나 제어 이력 만료도 이 자료를 지우지 않는다. 자료가 부족한 동안 새 주문과 정상 감독일 집계를 보류한다. 보완으로 과거 주문을 실행하거나 기존 중지·승인을 해제하지 않는다.
- `recordTradingFailure(source, reason)`는 장애와 새 제어 버전을 저장한다. `control`, `records`, `supervision`은 모든 새 주문을 막는다. `notification`은 확인된 사전 승인 위험 축소 매도만 허용한다. `recoverTradingControl(source, revision, evidence)`는 해당 버전의 모든 장애에 대해 각각 제어·기록 정상 확인(`verified`), 감독 재인증(`authenticated`), 전달 서비스 수락(`accepted`)을 요구한다. 이 근거는 해당 기능 담당 모듈이 확인해 전달하며 브라우저가 임의로 지정하지 않는다. 수동 중지·손실 제한·미확인 주문·대조 실패가 있으면 자동 해제하지 않는다.
- `expireTradingControlHistory(source, before)`는 지정 시각보다 오래된 제어 이벤트만 제거한다. 활성 제한과 현재 버전, 위험 기록, 주문·예약·취소 근거는 유지한다. 보관 기한을 임의로 정하거나 정기 삭제를 실행하지 않는다.

## 일일 조사 마감

실행 계획의 scanCompletedAt에는 해당 회차의 일봉 검증과 순위 산출을 마친 시각을 넣는다. 표본만 있거나 완료 여부가 불명확하면 null을 전달한다. 개장 1시간 전을 넘기거나 시장 목록·일봉·ETF 적격성 근거가 완료 시각보다 늦으면 매수를 보류한다. 매수 직전 다시 확인한 개장 시각으로도 마감을 검사한다. 기존 매도 권한과 주문 직전 시세·계좌 검사는 유지한다. [조사 처리량 검증](trading-market-acceptance.md#일일-조사-판정)은 별도로 수행한다.
