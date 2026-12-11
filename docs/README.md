# 문서 안내

현재 제품의 요구사항은 [#278](https://github.com/mochafreddo/stock-scout/issues/278)과 [#283의 계약](https://github.com/mochafreddo/stock-scout/issues/283#issuecomment-6686267791)을 따른다. 용어는 [용어집](../GLOSSARY.md), 전환 범위와 검증 근거는 [전환 기록](toss-transition.md)에 있다.

## 현재 조회 도구

| 필요한 작업 | 문서 |
| --- | --- |
| 실행 환경과 인증 없는 합성 실행 | [시작 안내](getting-started.md) |
| 시장·계좌 명령의 인수와 JSON 의미 | [토스 CLI 레퍼런스](toss-cli.md) |
| 로컬 에이전트의 명령 발견과 사용 | [에이전트 사용 지침](toss-agent-usage.md) |
| 로컬 준비 점검과 승인 후 복구 인계 | [CLI 준비 점검](toss-cli.md#로컬-조회-준비-점검), [인증 상태 복구](auth-recovery.md) |
| 허용·권한·접근 준비 | [접근 준비와 사용자 재결정](toss-access-readiness.md) |
| OCI 주봉 후보 알림 예약·운영 인수 | [OCI 알림 운영 안내](oci-candidate-alert.md) |
| 로컬 검사와 Git 훅 | [개발 안내](development.md) |
| 요청 흐름·모듈 경계·공유 상태의 소유권 | [구조 설명](architecture.md) |
| 현재 설계와 대체 관계 | [ADR 목록](adr/README.md) |

## 설계·감사 이력

- [조회 개선 설계](https://github.com/mochafreddo/stock-scout/blob/774bd6d3b46f1aed30c2a3482bda449f536fc570/docs/query-improvements.md)
- [테스트 감사와 후속 조치](https://github.com/mochafreddo/stock-scout/blob/774bd6d3b46f1aed30c2a3482bda449f536fc570/docs/testing-audit.md)
- 코드 검토 후속 결정 [11월 15~29일 통합 기록](https://github.com/mochafreddo/stock-scout/blob/774bd6d3b46f1aed30c2a3482bda449f536fc570/docs/review-remediation.md), [11월 27일](https://github.com/mochafreddo/stock-scout/blob/774bd6d3b46f1aed30c2a3482bda449f536fc570/docs/review-remediation-2026-11-27.md), [11월 29일](https://github.com/mochafreddo/stock-scout/blob/774bd6d3b46f1aed30c2a3482bda449f536fc570/docs/review-remediation-2026-11-29.md), [11월 30일](https://github.com/mochafreddo/stock-scout/blob/774bd6d3b46f1aed30c2a3482bda449f536fc570/docs/review-remediation-2026-11-30.md), [12월 3일](https://github.com/mochafreddo/stock-scout/blob/774bd6d3b46f1aed30c2a3482bda449f536fc570/docs/review-remediation-2026-12-03.md)

## 토스 검증 기록

검사 환경, 수용한 예외와 미관측 범위는 [전환 기록](toss-transition.md)에서 확인할 수 있다.

## 과거 제품 기록

Mac 예약 Dot의 [운영 안내 이력](https://github.com/mochafreddo/stock-scout/blob/9e0c7f527cc32a7059ee8c24624f22f658ffe3a9/docs/scheduled-dot-market.md)과 [실제 예약 인수 #360](https://github.com/mochafreddo/stock-scout/issues/360)을 보존한다. 전환 근거는 [ADR 0024](adr/0024-private-mcp-for-scheduled-dot.md)에 있다.

종료된 KIS·내장 모델 제품의 안내·ADR·인수·연구·증거 자료는 [정리 직전 리비전의 문서 색인](https://github.com/mochafreddo/stock-scout/blob/e070a7ae4ce3376e71d96782536f00a318a408ed/docs/README.md#과거-제품-기록)에서 찾을 수 있다. [#237](https://github.com/mochafreddo/stock-scout/issues/237)은 당시 제품의 명세다.
