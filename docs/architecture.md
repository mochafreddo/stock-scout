# 조회 CLI의 구조와 데이터 흐름

Stock Scout는 명령 하나를 실행하고 JSON 하나를 반환하는 TypeScript 로컬 CLI다. 외부 에이전트가 조회 순서와 분석·추천을 결정하며, CLI는 입력·응답 검증과 인증·계좌 선택·호출 제한을 담당한다. 실행 방법은 [시작 안내](getting-started.md), 외부 계약은 [CLI 레퍼런스](toss-cli.md), 수정 절차는 [개발 안내](development.md)를 따른다.

## 실행 흐름

```mermaid
flowchart TD
    A[CLI 인수] --> B[toss.ts: 명령 선택과 입력 검증]
    B --> C[명령 모듈: 조회 조건]
    C --> D[TossClient: 인증·계좌·HTTP·한도]
    D --> E[토스 Open API]
    E --> D
    D --> F[명령 모듈: 응답 검증과 의미 표시]
    F --> G[toss.ts: JSON·진단·종료 코드]
```

[진입점](../scripts/toss.ts)은 명령을 선택하고 명령별 조건을 구성한 뒤 공통 클라이언트로 조회한다. 명령 모듈은 공급자 응답을 검증해 유효한 자료와 누락 이유·페이지 정보를 반환한다. 진입점은 출처와 조회 시각을 붙이고 민감한 출력이 없는지 검사한 뒤 JSON을 stdout에 출력한다. 오류 진단은 stderr로 출력한다.

`--help`는 클라이언트를 만들지 않고 명령 목록을 반환한다. `account-select`는 클라이언트의 보호 상태를 확인하고 선택 정보를 로컬에 저장하지만 HTTP 요청은 보내지 않는다. 일반 조회·도움말·계좌 선택의 출력 차이는 [공통 출력 계약](toss-cli.md)을 따른다.

로컬 조회 준비 점검에서 공유 요청 조정자는 기존 조회와 같은 방식으로 보호 상태를 읽고 검증해 토큰 상태와 차단 사유를 순서대로 반환한다. CLI와 예약 Dot은 [toss-readiness.ts](../scripts/toss-readiness.ts)의 순수 함수를 공유한다. `classifyReadiness`는 토큰 상태와 사유로 준비 상태를 판정한다. `validReadinessWait`는 유일한 사유가 `WAIT_REQUIRED`이고 대기 시간이 양의 안전한 정수일 때만 `retryAfterMs`를 허용한다.

CLI의 `readinessResult`는 관측값으로 준비 점검 JSON의 결과 행을 구성하고 첫 사유를 대표 오류 코드로 사용한다. 진입점은 클라이언트 생성, 최종 마감 검사와 출력 가림을 담당한다. 초기화 전후에 오류가 발생하면 민감한 값을 가린 뒤 확정한 오류 코드와 시계 원인으로 같은 함수를 호출한다. 예약 Dot은 CLI 실행기가 반환한 JSON과 종료 코드를 검증하고, 결과 행의 준비 상태가 공통 함수의 판정과 일치하는지, 대기 시간이 있으면 허용 조건을 충족하는지 확인한다.

## 모듈별 책임

| 모듈 | 책임 | 주요 검사 |
| --- | --- | --- |
| [toss.ts](../scripts/toss.ts) | 명령 발견·분기, 출처·결과 조립, 중단 신호와 안전한 오류 출력 | [공통 CLI](../tests/toss.test.mjs), [에이전트 소비](../tests/toss-agent-cli.test.mjs) |
| [toss-client.ts](../scripts/toss-client.ts) | 토큰 발급·복구 판단, 계좌 선택·범위, 커서 문맥, HTTP·실행 예산과 내부 공유 요청 조정 | [공통 CLI](../tests/toss.test.mjs), [시계](../tests/toss-clock.test.mjs), [응답·상태 크기](../tests/toss-auth-size.test.mjs), 계좌·주문 검사 |
| [toss-values.ts](../scripts/toss-values.ts) | 소수 문자열·시각·객체·심볼 검증과 유효 항목/누락 분류 | 명령별 공개 CLI 검사 |
| [toss-stock.ts](../scripts/toss-stock.ts) | 종목 식별과 모호한 후보의 선택 요구, 날짜 지정 봉의 미국 시장 확인 | [종목](../tests/toss-stock.test.mjs), [봉 날짜](../tests/toss-candle-date.test.mjs) |
| [toss-discovery.ts](../scripts/toss-discovery.ts) | 순위와 거래 가능 종목 목록의 입력·조회 조건·출처·응답 해석, 집계 범위 | [탐색](../tests/toss-discovery.test.mjs) |
| [toss-prices.ts](../scripts/toss-prices.ts) | 가격 조회와 원천 시각 경과 시간 | [공통 CLI](../tests/toss.test.mjs), [보고 시점 소비](../tests/price-consumer.test.mjs) |
| [toss-market.ts](../scripts/toss-market.ts) | 호가·최근 체결의 입력·조회 조건·출처·응답 해석, 공급자 순서 보존 | [시장 자료](../tests/toss-market.test.mjs) |
| [toss-candles.ts](../scripts/toss-candles.ts) | 봉 조건·응답, 거래일 선택, 순차 일봉 묶음 조립 | [봉](../tests/toss-candles.test.mjs), [날짜](../tests/toss-candle-date.test.mjs), [묶음](../tests/toss-candles-batch.test.mjs) |
| [toss-sessions.ts](../scripts/toss-sessions.ts) | 세션·거래 제약의 입력·조회 조건·출처·응답 해석, 문서상 거래 규칙·미확인 구분 | [세션·제약](../tests/toss-sessions.test.mjs) |
| [toss-account.ts](../scripts/toss-account.ts) | 계좌 조회의 입력·응답 검증 함수·출처 조립, 보유와 통화별 현금 기반 매수 가능 금액 검증 | [계좌](../tests/toss-account.test.mjs), 거래내역·주문 검사 |
| [toss-account-pagination.ts](../scripts/toss-account-pagination.ts) | 계좌 페이지 입력·커서와 문맥의 결합·서명 대상 구성 | [거래내역](../tests/toss-transactions.test.mjs), [주문](../tests/toss-orders.test.mjs) |
| [toss-transactions.ts](../scripts/toss-transactions.ts) | 결제 기준 거래내역과 페이지 | [거래내역](../tests/toss-transactions.test.mjs) |
| [toss-orders.ts](../scripts/toss-orders.ts) | 일반·조건 주문의 조회 조건·상태·페이지 | [주문](../tests/toss-orders.test.mjs) |
| [toss-order-draft.ts](../scripts/toss-order-draft.ts) | 호출자가 제공한 주문 조건·상장 종목·정규장 일정을 오프라인에서 검증해 앱에서 직접 검토할 주문 초안을 반환한다. [초안 검증](adr/0022-offline-order-draft-validation.md) · [상장 종목 식별](adr/0023-order-draft-listing-identity.md) | [주문 초안 CLI](../tests/toss-order-draft.test.mjs) |
| [dot-mcp.ts](../scripts/dot-mcp.ts) · [run-dot-mcp.ts](../scripts/run-dot-mcp.ts) | 예약 Dot의 시장 조회를 기존 CLI에 전달하고 회차 동안 루프백 서버와 터널을 운영한다. | [MCP 요청과 응답](../tests/dot-mcp.test.mjs), [시장 조회](../tests/dot-mcp-market.test.mjs), [회차 제어](../tests/dot-mcp-window.test.mjs) |

모듈은 조회 조건과 결과의 의미를 담당하고, 인증이나 공유 파일 쓰기는 `TossClient`를 통한다. 모듈별 함수 배치는 내부 구현이며 외부 소비자의 계약은 CLI 입출력이다. 런타임은 Node.js 표준 모듈과 저장소의 TypeScript 모듈을 사용한다. 개발 의존성과 검사 범위는 [package.json](../package.json)과 [tsconfig.json](../tsconfig.json)에 있다.

## 공유 상태의 소유권

각 CLI 프로세스는 자신의 `TossClient`와 실행 예산을 가진다. 같은 보호 디렉터리를 쓰는 프로세스들은 디스크의 인증·호출 간격 상태를 공유한다. 직접 CLI 호출에는 상주 서버나 요청 대기열이 없다. 예약 Dot의 [회차 대기열](../scripts/dot-mcp-window.ts)은 한 회차의 시장 조회를 한 건씩 실행하며, 승인된 CLI 실행기가 시작한 HTTP 요청에는 같은 공유 호출 간격이 적용된다. 연결 설계는 [ADR 0024](adr/0024-private-mcp-for-scheduled-dot.md), Mac 설정과 회차 종료 절차는 [예약 운영 안내](scheduled-dot-market.md)에 있다.

`toss-client.ts` 내부의 공유 요청 조정 모듈은 인증·호출 간격 상태의 읽기·쓰기, 발급 잠금, 전송 시작과 예약, 공급자 대기 기록의 게시·병합을 소유한다. `TossClient`는 인증·호출 간격의 원시 공유 상태나 해당 잠금 이름을 다루지 않고, 토큰 발급 필요 여부·응답 검증·재시도와 실행 예산을 판단한다. 계좌 선택과 계좌 잠금은 기존 클라이언트 책임이다.

`TossClient`는 `TOSS_STATE_DIR`의 절대·정규 경로, 저장소 밖 위치, 디렉터리·파일 소유자와 권한을 확인한다. 파일 이름과 준비·복구 절차는 [보호 상태 계약](toss-cli.md)에 있다. 실제 비밀값이나 개인별 저장 위치를 이 문서에 기록하지 않는다.

| 잠금 | 보호하는 작업 |
| --- | --- |
| `issuance.lock` | 토큰 재확인과 필요한 발급·명시적 만료 복구 |
| `client.lock` | 상태 읽기·쓰기, 공유 호출 간격 예약, 다음 예약에 적용할 공급자 대기 기록 병합 |
| `account.lock` | 명시적인 기본 계좌 선택 저장 |

공유 요청 조정은 짧은 호출 잠금 안에서 예약을 저장하고 실제 전송을 시작한 뒤 예약을 다시 저장한다. 응답을 기다리는 동안에는 호출 잠금을 유지하지 않는다. 응답 헤더에서 얻은 공급자 대기 기록은 요청 시간 초과를 검사하기 전에 게시하며, 병합한 공유 상태를 저장한 뒤에만 개별 기록을 삭제한다.

상태 저장은 새 임시 파일에 기록하고 동기화한 뒤 이름을 교체하는 방식이다. 응답별 공급자 대기 파일은 잠금 밖에서 게시하며 다음 잠금 소유자가 공유 상태에 병합한다. 발급 요청을 보내기 전에 `pending`을 기록하며, 발급 결과가 불명확하면 자동 재발급하지 않는다. 비정상 종료로 남은 잠금도 자동 삭제하지 않는다. 저장소 밖 파일이므로 Git 복원으로 복구할 수 없으며, 복구 전 실행 종료와 기존 상태 보존을 확인해야 한다.

공유 호출 간격은 부팅과 운영체제 시계 영역에 연결된 단조 시계를 사용한다. 실행 시간은 벽시계·프로세스 단조 시계·공유 시계의 남은 시간 중 가장 작은 값으로 제한한다. 시계 영역 불일치나 이전 상태 형식은 오류로 남기며 자동 초기화하지 않는다. 실행·HTTP 예산과 재시도 횟수의 값은 [CLI 레퍼런스](toss-cli.md)에서 관리한다.

## 계좌 조회와 출력 경계

계좌 조회는 저장된 별칭·선택 계좌·허용 명령 범위를 확인한 뒤 계좌 목록에서 선택 계좌의 유효성을 대조한다. 목록 요청에는 계좌 헤더를 붙이지 않고, 대상 자료 요청에 선택 계좌 헤더를 붙인다. 첫 계좌나 다른 계좌로 자동 대체하지 않는다.

`toss-account.ts`는 계좌 조회 명령을 해석해 검증된 조회 조건·응답 검증 함수·출처 정보를 함께 준비한다. 거래내역과 주문의 세부 검증은 각 명령 모듈에 둔다. 진입점은 입력 검증 후 클라이언트를 만들고, 클라이언트가 저장된 계좌 선택과 범위를 확인한 뒤에만 별칭과 명령별 출처를 붙인다.

계좌 페이지 모듈은 페이지 크기·커서·문맥의 공통 입력 규칙과 서명 대상을 구성한다. 거래내역·주문 모듈은 고유 필터 검증과 응답 해석을 유지한다. 일반 진행 중 주문의 페이지 없음과 조건 주문의 커서 형식 차이도 보존한다. 클라이언트는 자격 증명을 보관하고 HMAC 서명과 검증을 수행한다.

계좌 페이지 문맥은 계좌·자격 증명·조회 조건·공급자 커서를 HMAC으로 연결한다. 소비자는 반환된 `cursor`와 `context`를 함께 전달하며, 필터나 계좌가 바뀐 문맥을 재사용하지 않는다. 페이지 크기는 다음 조회에서 바꿀 수 있다. 기존 거래내역 문맥 형식은 유지하며, 봉의 `nextBefore`는 이 계좌 커서와 다른 방식이다.

클라이언트는 비밀값과 계좌 식별자를 추적한다. 명령별 파서는 허용된 필드를 결과에 옮기고, 최종 출력에서 비밀값이 발견되면 정상 자료를 출력하지 않는다. 오류의 공급자 코드·요청 식별자도 형식 검증과 민감한 값 검사를 거친다. 이 로컬 범위 제한은 공급자가 강제하는 조회 전용 권한의 증거가 아니다. 접근·전달 허용과 남은 미확인은 [접근 기록](toss-access-readiness.md)을 따른다.

## 부분 결과와 묶음 조회

공통 항목 검증은 잘못된 항목을 `omissions`로 분리한다. 비어 있지 않은 응답에서 모든 항목이 무효하면 오류다. 정상 빈 배열은 자료 형식 오류와 구분한다. 페이지가 남거나 확인하지 못한 범위가 있으면 명령 모듈이 부분 결과를 표시한다.

`candles-batch`는 하나의 클라이언트로 요청 순서대로 각 종목의 일봉 한 페이지를 조회한다. `date` 선택 시 종목의 미국 시장 확인 요청도 같은 예산을 쓴다. 종목별 `success`·`partial`·`error`·`not_queried`와 요약·출처를 보존하고, 최상위 상태는 사용 가능한 종목 결과가 있는지를 반영한다. 정상 빈 페이지도 사용 가능한 결과다.

SIGINT·SIGTERM과 예산 초과를 처리할 수 있으면 완료한 종목을 반환한다. 진행 중 종목의 오류와 이후 미조회 종목은 구분한다. 강제 종료나 충돌 뒤 결과 복구·파일 저장·자동 재개는 제공하지 않는다. 소비자는 페이지와 종목별 상태를 확인해 후속 조회를 결정한다.

## 소비 예제와 검증 범위

[일봉 소비 예제](../examples/candle-consumer.mjs)와 [가격 소비 예제](../examples/price-consumer.mjs)는 CLI JSON을 stdin으로 받고 외부 호출 없이 계산·분류한다. 실행 절차와 해석 한계는 [에이전트 지침](toss-agent-usage.md)에 있다. 예제의 `Number` 계산은 금융 계산의 정밀도 보장이나 추천 알고리즘이 아니다.

공개 CLI 검사는 실제 하위 프로세스와 격리된 상태를 사용하고 외부 HTTP·필요한 시계를 대체한다. 테스트 정의와 실행 결과, 실제 토스 관측과 소비 환경 관측은 서로 다른 근거다. 현재 구현을 설명하는 이 문서가 과거 공급자 검증을 새로 수행한 결과를 뜻하지는 않는다. 전환의 이유와 당시 수용한 한계는 [ADR 0019](adr/0019-toss-query-tools-transition.md)와 [전환 기록](toss-transition.md)에 있다.
