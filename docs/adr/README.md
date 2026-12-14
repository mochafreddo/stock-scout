# 설계 결정 기록

현재 제품 전환은 [ADR 0019](0019-toss-query-tools-transition.md)를 따른다.

## 현재 적용하는 결정

- [0004 커밋 대상 스냅샷을 검사한다](0004-staged-commit-validation.md)
- [0019 토스 조회 도구로 전환하고 기존 KIS·내장 모델 경로를 제거한다](0019-toss-query-tools-transition.md)
- [0020 저장 완료한 기본 계좌 선택은 성공으로 반환한다](0020-account-selection-commit-result.md): 합의한 설계이며 구현 완료를 뜻하지 않는다.
- [0021 훅은 스냅샷의 lockfile로 개발 의존성을 준비한다](0021-pnpm-snapshot-dependencies.md)
- [0022 주문 초안은 호출자가 제공한 일정으로 오프라인에서 검증한다](0022-offline-order-draft-validation.md): 합의한 설계이며 구현 완료를 뜻하지 않는다.
- [0023 주문 검토 카드에 선택한 상장 종목을 보존한다](0023-order-draft-listing-identity.md)
- [0024 예약 Dot은 비공개 MCP로 시장 자료를 조회한다](0024-private-mcp-for-scheduled-dot.md): 종료된 예약 경로의 설계 이력이다. 운영 전환은 [ADR 0027](0027-oci-ai-investment-report.md#검증과-전환)에 기록했다.
- [0025 API 주문 제출은 먼저 모의 서버에서 검증한다](0025-mock-only-order-submission.md): 합성 주문 검증은 완료했으며 실주문은 범위에서 제외한다.
- [0026 후보 알림 작업과 조회 CLI를 한 저장소에서 관리한다](0026-colocate-candidate-alert-worker.md): 실운영 인수는 [#475](https://github.com/mochafreddo/stock-scout/issues/475)에서 확인한다.
- [0027 OCI에서 수집한 자료로 AI가 투자 검토 보고서를 작성한다](0027-oci-ai-investment-report.md): 운영 인수는 [#484](https://github.com/mochafreddo/stock-scout/issues/484)에 기록했다.
- [0028 개인용 시장 자료 연구는 토스증권 사전 문의 없이 진행한다](0028-personal-market-data-research.md)

현재 실행 흐름은 [구조 설명](../architecture.md), 인수·JSON 계약은 [CLI 레퍼런스](../toss-cli.md)를 따른다. 이 색인은 결정의 적용 관계를 안내하며 실행 계약을 별도로 유지하지 않는다.

## 과거 제품의 결정

ADR 0001~0003·0005~0018은 종료된 KIS·내장 모델 제품의 당시 결정이다. [과거 제품 기록](../README.md#과거-제품-기록)에서 원문을 찾을 수 있다.
