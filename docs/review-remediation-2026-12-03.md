# dcdc08ed 전체 코드베이스 검토 후속 결정

로컬 `HEAD`와 원격 `main`이 일치한 [`dcdc08ed`](https://github.com/mochafreddo/stock-scout/commit/dcdc08ed731096e3b3fcca2a24b0001d5cb526e9)를 기준으로 네 결정을 합의했다. 명세와 전체 합성 검사 기준은 [#455](https://github.com/mochafreddo/stock-scout/issues/455)에 있다.

| 결정 | 공개 검증 경계 |
| --- | --- |
| [보호 상태 파일 경합 #456](https://github.com/mochafreddo/stock-scout/issues/456) | 준비 점검에서 안전한 공유 상태 파일이 열린 뒤 사라지거나 계좌 조회에서 저장 계좌 파일에 같은 일이 생기면 현재 파일을 한 번 다시 연다. 준비 점검에서 열린 대기 기록이 사라지면 저장된 공유 상태를 필수로 읽고 이미 확인한 마감과 비교한다. 합성 CLI에서 세 경합과 권한·하드 링크·재확인 실패를 구분하고, 준비 점검의 무변경·HTTP 0건·정확한 `retryAfterMs`와 최신 계좌 권한을 확인한다. |
| [조건 주문 수량 #457](https://github.com/mochafreddo/stock-scout/issues/457) | 음수 수량의 원문을 표시하되 부호의 의미를 미확인으로 남기고 방향별 수량 합계에서 제외한다. 합성 CLI로 긴 음수 소수 문자열 보존을 확인할 수 있다. 부호 의미는 공급자의 조건 주문 목록 응답 명세가 확인될 때 다시 판단한다. |
| [예약 Dot 결과 검증 #458](https://github.com/mochafreddo/stock-scout/issues/458) | 루프백 MCP에서 일정 한 행의 요청일 일치와 선택지의 시장·ISIN 조합 고유성을 확인한다. 정상 부분 결과와 구별되는 선택지를 전달하고, 위반에는 기존 확인 불가 결과를 반환한다. |
| [표준 bare Git 저장소 #459](https://github.com/mochafreddo/stock-scout/issues/459) | 합성 CLI에서 일반 작업 트리와 표준 bare Git 저장소를 자격 증명 파일을 열기 전에 거부한다. 표식 하나뿐인 외부 경로는 허용한다. 표식이 우연히 함께 있는 경우와 사용자 지정 Git 배치의 한계는 [CLI 설정 안내](toss-cli.md#보호된-설정과-공통-상태)에 명시한다. |

실제 Toss 호출, 실계좌 접근, 배포와 예약 재요청은 이 검증 범위 밖이다. 실제 예약 재요청 인수는 [#453](https://github.com/mochafreddo/stock-scout/issues/453)에서 추적한다.
