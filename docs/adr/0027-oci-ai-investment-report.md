# OCI에서 수집한 자료로 AI가 투자 검토 보고서를 작성한다

2026-12-09에 미국 주식의 신규 매수와 보유 종목의 매도 검토를 한 보고서에서 다루기로 결정했다. 같은 저장소의 OCI 예약 작업이 [토스 조회 CLI](../toss-cli.md)로 자료를 수집하고, OpenAI API에 직접 연결해 AI의 판단을 받은 뒤 지정 텔레그램 개인 채팅에 보낸다. [ADR 0019](0019-toss-query-tools-transition.md)의 공개 조회 CLI와 [ADR 0026](0026-colocate-candidate-alert-worker.md)의 OCI 운영 경로를 사용한다. 이 기록은 처음 합의한 설계와 이후 운영 경로 선택을 담는다.

## 수집과 판단의 경계

미국 거래일 21:00 KST에 미국 시장의 1일 거래대금 상위 20개와 기본 계좌에 보유한 미국 주식을 조사한다. 순위 밖 보유 종목도 매도 검토 범위에 들어간다. 종목과 상장 시장을 확인하고, 주봉 흐름을 판단할 수정 일봉과 확인 가능한 시세·공식 실적 일정 자료를 모은다. 프로그램이 조회 범위와 한도를 관리하고 실제 수집 결과의 출처·기준 시각·누락을 기록한다.

AI는 한 번에 받은 자료로 매수·매도·유지·보류 의견과 우선순위를 정한다. 주봉을 기본 관점으로 삼고 시세와 실적 일정 등 다른 근거도 해석한다. 보고서에 의견·근거·자료 기준 시각을 담고 마지막에 [프로그램 사용 피드백](../../GLOSSARY.md#language)을 붙인다. 주문 가격과 수량은 제시 범위에서 제외하며 거래 결정과 주문은 사용자가 맡는다. 기존처럼 프로그램이 세 종목을 고르면 순위 밖 보유 종목을 놓친다. AI가 후속 조회까지 직접 선택하면 회차별 조회량과 자료 전송 범위가 달라진다. 수집과 판단을 나누면 합의한 범위를 한 번의 예약 작업으로 다룰 수 있다.

## 자료 전달과 운영

지정한 OpenAI 모델을 회차당 한 번 직접 호출하고 `store: false`를 사용한다. 계좌 자료는 미국 보유 종목·수량·평균매수가·평가액과 USD 현금 기반 매수 가능 금액으로 제한한다. 계좌 식별자, 자격 증명, 거래·주문내역은 모델에 전달하지 않는다. 텔레그램에는 승인된 보고서 항목만 표시한다. `store: false`와 기본 악용 모니터링 로그의 보관은 별개다. 실제 전송 전에는 OCI의 계좌 접근 범위, 실제 OpenAI 프로젝트의 데이터 처리 설정과 텔레그램 전송 범위를 확인한다. [OpenAI 데이터 정책](https://developers.openai.com/api/docs/guides/your-data) · [계좌 접근 조건](../toss-access-readiness.md)

계좌 자료가 일부 빠지면 확인한 종목을 검토하고 빠진 범위를 밝힌다. 보유 내역을 확인하지 못하면 확보한 시장 자료로 신규 후보를 살피고 개인화된 매도 판단은 보류한다. 모델 응답을 받지 못하거나 사용할 수 없으면 분석 보류와 사유를 보낸다. 프로그램이 모델 출력의 형식과 종목·근거 참조를 검사하고 보고서를 렌더링한다. 텔레그램 본문 한도를 넘는 보고서는 전체 내용을 텍스트 파일 한 건으로 보낸다. [Telegram Bot API](https://core.telegram.org/bots/api#senddocument)

프로그램이 거래일별 모델 요청과 발송 상태를 관리한다. 예약과 수동 실행이 겹치면 먼저 시작한 회차가 작업을 진행하고 다른 실행은 모델 호출이나 발송을 시작하지 않는다. 실제 종료 뒤 결과가 불명확하면 결과 미확인으로 기록하고 모델 요청이나 발송을 자동으로 반복하지 않는다.

## OpenRouter 운영 경로

2026-12-09에 사용자는 가상 자료 채팅 시험의 모델인 Claude Fable 5.2를 OpenRouter에서 추론 강도 `medium`으로 사용해 운영 준비를 진행하기로 했다. OCI 보고서 작업에서 `STOCK_SCOUT_REPORT_PROVIDER=openrouter`를 명시하고 OCI 전용 `OPENROUTER_API_KEY`를 보호된 서비스 환경에 둔다. 이 경로에서는 OpenRouter가 요청을 받아 Anthropic의 `anthropic/claude-fable-5.2`로만 전달한다. 다른 모델이나 제공자로 자동 전환하지 않는다. 제공자를 생략하거나 `openai`를 지정한 호출은 기존의 OpenAI 직접 요청을 사용한다. [모델과 데이터 보관 안내](https://openrouter.ai/anthropic/claude-fable-5.2) · [제공업체 라우팅](https://openrouter.ai/docs/guides/routing/provider-selection)

입력 범위, 회차당 요청 제한과 텔레그램에 표시할 필드는 두 경로에서 같다. OpenRouter 요청도 `store: false`를 사용한다. Fable 5.2에는 Anthropic의 안전성 모니터링용 데이터 보관이 적용되며 무보관을 지원하지 않는다. 실자료를 보내기 전에 OpenRouter 계정의 데이터 처리 설정, Anthropic의 해당 모델 정책, OCI 계좌 접근 범위와 지정 개인 채팅의 자료 범위를 확인한다. 웹 채팅에서 가상 자료 응답을 받은 결과와 OCI의 실제 예약·조회·모델 응답·채팅 수신은 별도로 확인한다.

## 검증과 전환

설계 검토 기준은 로컬과 원격 `main`에서 확인한 [`487c2c9`](https://github.com/mochafreddo/stock-scout/commit/487c2c986982552fea0dff763fb53f1437b4b1f7)이다. 공개 Toss CLI와 보고서 실행 명령의 `--send`에서 토스·OpenAI·텔레그램을 모의 처리한다. 순위 밖 보유 종목 포함, 전송 필드와 출력 가림, 근거 참조 검사, 정상 빈 결과·자료 누락·모델 실패, 긴 보고서 전달, 동시 실행 및 중단 후 재실행을 검증한다. 저장소의 전체 합성 검사와 타입 검사, 린트를 실행한다.

기존 주봉 후보 알림의 실제 OCI 예약·토스 조회·지정 개인 채팅 수신은 [#475](https://github.com/mochafreddo/stock-scout/issues/475)에서, 새 AI 보고서의 예약·조회·지정 모델 응답·수신은 [#484](https://github.com/mochafreddo/stock-scout/issues/484)에서 인수했다. 기존 알림 인수 후 [#485](https://github.com/mochafreddo/stock-scout/issues/485) 범위에서 [ADR 0024](0024-private-mcp-for-scheduled-dot.md)의 Dot 전용 실행 경로와 현행 운영 안내를 정리했다.

2026-12-11에 OpenAI 예약 목록을 조회했으나 기존 21:00 KST Stock Scout 예약에 해당하는 항목을 식별하지 못했다. ChatGPT 앱 권한 설정에는 `Stock Scout Market Pilot`이 표시되고 기본 권한을 상속한다. 이 설정에서 해당 MCP 연결의 활성 여부와 기존 예약에 연결됐는지는 확인할 수 없었다. OpenAI 쪽 예약 상태와 MCP 연결 상태는 미확인이다.
