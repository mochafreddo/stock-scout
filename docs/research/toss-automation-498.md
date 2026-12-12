# 토스증권만으로 국내·미국 주식의 추세 추종을 어디까지 자동화할 수 있는가

[#498](https://github.com/mochafreddo/stock-scout/issues/498) 조사 기준일은 2026-12-12 KST다. 아래 토스증권 공식 자료는 모두 이날 확인했다. [공식 문서 색인](https://developers.tossinvest.com/llms.txt)이 지정한 [REST 명세 1.2.32](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)와 [AsyncAPI 1.2.3](https://openapi.tossinvest.com/openapi-docs/latest/asyncapi.json)을 기준으로 삼았다. 두 링크의 `latest` 내용은 바뀔 수 있다. 저장소는 `97db3e88b2b2fc8121256d2e2b1189378d4bd4d9`에서 읽었다. 이번 조사에서는 실계좌 조회, 주문, 장애 재현을 하지 않았다.

## 결론

- **종목을 정해 놓고 일봉으로 스윙 신호를 계산하거나, 일봉을 주별로 묶어 중기 추세를 관찰할 수 있다.** 당시에 알 수 있었던 전체 종목을 대상으로 과거 수익률을 재현하기에는 자료가 부족하다. 특히 상장폐지 종목의 시세가 빠진다. [시세·캔들 FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)
- **개인 계좌의 반복 매매는 공식 사용 예에 포함된다.** 양 시장의 주문·정정·취소와 가격 조건 감시를 제공한다. 이동평균이나 주간 추세를 계산해 주문을 결정하는 전략의 실행은 이용자 프로그램 몫이다. [제품 안내](https://home.tossinvest.com/ko/open-api) · [주문 및 조건주문 명세](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)
- **모든 장애에서 무인으로 복구할 수 있다는 근거는 없다.** 주문 응답을 잃으면 중복 방지 기간이 짧고 연결 단절 중의 주문 이벤트는 재생되지 않는다. 현재 Stock Scout에서 실제 인수한 범위는 조회와 보고까지다. [주문 FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md) · [웹소켓 연동 가이드](https://openapi.tossinvest.com/openapi-docs/overview.md) · [전환 기록](../toss-transition.md) · [보고서 인수 기록](../adr/0027-oci-ai-investment-report.md)

## 시세와 과거 연구의 한계

| 대상 | 공식 자료에서 확인한 내용 | 연구 결과에 미치는 영향 |
| --- | --- | --- |
| 종목 선정 | [REST의 `stocks/all`, `stocks`, `rankings`](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)은 토스 거래 대상 목록, 상장·폐지일, 국내·미국 상위 100위까지의 순위를 제공한다. 목록과 순위에는 과거 특정일을 지정하는 인수가 없다. `DELISTED` 필터가 있어도 [FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)에 따르면 상장폐지 종목의 과거 시세는 조회할 수 없고 과거 거래정지 이력도 제공하지 않는다. | 현재 목록이나 오늘의 상위 종목을 과거에 그대로 적용하면 생존 편향과 미래 정보 사용 문제가 생긴다. 당시 구성과 탈락 종목의 손익을 복원할 수 없다. 이후 관측한 후보군으로 검증하더라도 수집 시작 전의 공백은 남는다. |
| 일봉과 주봉 | [`candles` 명세](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)는 종목별 일봉·1분봉을 최신순으로 최대 200개씩 반환한다. 다음 요청의 `before`는 `nextBefore` 그대로이며 상한을 포함한다. [FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)의 1분봉 시작일은 국내 2022-11-23, 미국 2021-12-01이다. 일봉에는 같은 제한이 없지만 전 종목의 최초 제공일은 미확인이다. | 주봉은 거래일별 일봉을 모아 계산할 수 있다. 일봉 시각은 현지 자정이어서 봉의 최종 확정 시각으로 쓸 수 없다. 휴장·단축장과 누락을 구분하고, 종가를 보고 만든 신호가 같은 종가에 체결됐다고 가정하면 미래 정보를 쓰게 된다. |
| 국내 | [시세 FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)상 국내 시세는 KRX·NXT 통합이다. 일봉 종가는 통합 마지막 체결가여서 등락률 기준가와 다를 수 있다. 무체결 분은 직전가 또는 기준가와 거래량 0으로 채운다. NXT 미거래 종목의 15시 30분 봉은 16시까지 바뀔 수 있다. | 정규장 종가 기준 전략과 통합 종가 기준 전략의 신호가 달라질 수 있다. 거래량 0인 분에 표시된 가격으로 매매할 수 있었다고 볼 수 없다. |
| 미국 | [시세 FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)상 일봉 OHLC는 정규장 기준이고 거래량에는 시간외가 포함될 수 있다. 호가·체결은 일부 거래소 기준으로 미국 전체 최우선 호가가 아니다. 무체결 분은 빠지고 1분봉에는 특수 체결과 늦은 보고가 반영될 수 있으며 정정·취소는 반영되지 않는다. | 분봉 합계와 일봉 거래량을 맞출 수 없다. 분봉 고저가만으로 손절·목표가 체결 여부나 체결 순서를 확정할 수 없다. |
| 가격 조정과 비용 | [수정주가 FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)에 따르면 기본 수정주가는 거래량도 조정한다. 국내는 기준가가 직전 정규장 종가와 다르면, 미국은 둘의 차이가 5%를 초과하면 적용된다. 과거 일부 구간은 `adjusted=false`여도 원가격이 없다. [환율·수수료 명세](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)의 환율은 참고용이고 수수료율은 현재 계좌 기준이다. | 미국 소액 배당 등이 빠지므로 수정주가 수익률을 배당 재투자 총수익률로 볼 수 없다. 당시 주문 가격, 환전 비용, 세금, 수수료, 예상 가격과 실제 체결가의 차이까지 반영한 순수익률은 별도 근거가 필요하다. |

양 시장의 [장 운영 정보](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)는 기준일과 인접 영업일의 세션 시각을 한국 시간으로 반환한다. 국내는 거래소별 시간 대신 통합 시간을 제공한다. 미국은 뉴욕 날짜로 조회하며 데이·프리·정규·애프터 세션이 각각 비어 있을 수 있다. [최근 체결](https://openapi.tossinvest.com/openapi-docs/faq.md)은 최대 50건이고 과거 페이지가 없다. [실시간 호가·체결](https://openapi.tossinvest.com/openapi-docs/latest/asyncapi.json)도 초기 스냅샷과 유실 감지용 순번이 없고 중간 자료가 빠질 수 있어 전 체결 이력을 복원할 수 없다.

## 계좌와 주문

| 기능 | 문서상 지원과 제약 |
| --- | --- |
| 계좌·주문 여력 | [계좌·자산·주문 정보 명세](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)상 본인 종합매매 계좌만 조회하며 자녀 계좌는 제외한다. 선택한 계좌의 국내·미국 주식 보유량, 평균매수가, 평가손익, 통화별 현금 기반 매수 가능 금액, 종목별 판매 가능 수량과 수수료율을 조회한다. 매수 가능 금액은 총 현금이나 출금 가능액을 뜻하지 않는다. [주문 FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)상 미국 주식 주문 시 자동환전은 지원하지 않는다. |
| 일반 주문 | [`OrderCreateRequest`](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)는 지정가·시장가와 기본 당일 유효 조건을 제공한다. 미체결분은 장 종료에 따라 취소된다. 국내 시가단일가 `OPG`는 지정가·시장가, 미국 장마감 `CLS`는 지정가만 가능하다. [FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)상 국내 생성·정정에는 통합 거래소 설정(SOR)이 필요하다. 미국 금액 주문과 소수 수량 매도는 시장가로 정규장 시작부터 종료 1시간 전까지만 받는다. 소수 수량은 매도만 최대 6자리다. |
| 정정·취소 | [`orders/{orderId}/modify`, `cancel`, `OrderOperationResponse`, `OrderStatus`](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)상 국내 정정은 양의 정수 수량이 필수이고 미국은 가격만 정정한다. 이미 체결된 물량은 취소할 수 없다. 정정·취소 응답에는 원주문과 다른 ID가 온다. 대기 후 거절되면 별도 기록이 생기고 원주문은 이전 상태로 돌아간다. 취소·대체된 원주문에도 부분 체결량이 남을 수 있다. |
| 조건주문 | [`conditional-orders` 명세](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)상 단일 가격 조건(`SINGLE`), 두 매도 조건 중 하나 발동 시 다른 쪽 취소(`OCO`), 매수 체결 뒤 매도 감시(`OTO`)를 지원한다. 뒤의 두 방식은 지정가 전용이다. 만료일은 최대 1년이다. 국내는 KRX 정규장, 미국은 거래 가능한 모든 시간에 발동하며 감시 세션을 선택할 수 없다. 조건 충족으로 생성된 주문은 `triggeredOrderId`로 확인한다. 발동만으로 체결을 확정할 수 없다. |
| 조건 변경 | [조건주문 수정 명세](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)상 감시·일시정지 중에만 수정할 수 있다. 기존 조건을 취소하고 새로 생성하므로 ID가 바뀐다. 조건을 취소해도 이미 접수된 일반 주문은 남는다. |

## 장애가 났을 때 확인할 수 있는 범위

1. **생성 응답이 유실된 경우** [주문 FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)는 일반 주문 생성 때 선택한 `clientOrderId`와 본문이 모두 같으면 10분 이내에 기존 결과를 반환한다고 설명한다. 처리 중이면 `409 request-in-progress`, 본문이 다르면 `422 idempotency-key-conflict`다. 키가 없거나 기간이 지나면 새 주문이 된다. [REST 목록·상세](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)에는 이 키로 검색하는 인수가 없고 정정·취소에 같은 중복 방지 계약도 확인되지 않는다. 종목과 수량만 일치하면 접수 여부는 여전히 미확인이다.
2. **접수 ID가 있는 경우** [주문 목록·상세](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)에서 같은 계좌와 `orderId`의 상태, 누적 체결량, 평균 체결가, 마지막 체결 시각을 대조할 수 있다. 일반 `OPEN`은 전량, 일반 `CLOSED`와 조건 양쪽 목록은 페이지당 최대 100건이다. 일반 주문의 `PARTIAL_FILLED`는 두 목록 모두에 올 수 있어 이 값만으로 잔량이 대기 중이라고 판단할 수 없다. [체결 조회 FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)상 API 미지원 호가 유형은 일반 조회에서 빠지며 개별 체결 기록을 반환하는 REST API도 없다. [거래내역](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)은 결제일 기준으로 주문 ID가 없고 국내 미결제 내역은 여러 주문을 합칠 수 있다. 당일까지 조회하면 미래 결제 예정분도 빠진다.
3. **연결이 끊긴 경우** [AsyncAPI의 주문·조건주문 채널](https://openapi.tossinvest.com/openapi-docs/latest/asyncapi.json)은 연결 중에만 무손실을 보장한다. 수신이 2초 이상 막히면 끊길 수 있다. 재연결과 구독 재선언 후 일반·조건 주문의 진행·종료 목록과 상세로 상태를 다시 확인할 수 있다. 취소된 조건주문은 REST에 나오지 않으므로 끊긴 사이의 취소 이벤트까지 복구할 수는 없다. 보유량과 매수·매도 여력은 결과를 대조하는 보조 자료다.
4. **조회도 불가능하거나 서로 어긋나는 경우** [약관 제4·12·13조](https://home.tossinvest.com/ko/terms/v2?id=752)는 장애 시 중단, 점검 중 잔고 차이, 거래기록 제공 요청을 다룬다. 앱의 주문 내역과 [고객센터](https://corp.tossinvest.com/ko/business) 문의가 추가 확인 수단이다. [오류 문의 안내](https://openapi.tossinvest.com/openapi-docs/faq.md)는 `requestId` 또는 대체 참조 ID를 제시한다. 다른 채널이 항상 가용하다는 보장은 확인되지 않았다. 접수 여부가 불명확한 상황에서 자동 재주문은 중복 위험이 있다.

## 호출 한도와 무인 운용 조건

[공식 호출 한도표](https://openapi.tossinvest.com/openapi-docs/overview.md)의 주요 REST 상한은 클라이언트별·그룹별 초당 요청 수다. 한 그룹을 쓰는 명령은 한도를 공유한다.

| 그룹 | 초당 상한 |
| --- | --- |
| 인증 / 계좌 목록 / 보유 / 거래내역 | 5 / 1 / 5 / 5 |
| 종목 상세 / 전체 종목 / 시장 정보 / 순위 | 5 / 1 / 3 / 5 |
| 현재가·호가·최근 체결 / 캔들 | 15 / 20 |
| 일반 주문 생성·정정·취소 / 주문 조회 / 주문 가능 정보 | 10 / 5 / 6 (주문 가능 정보는 한국 시간 09시부터 09시 10분까지 3) |
| 조건주문 생성·수정·취소 / 조건주문 조회 | 5 / 10 |

- [응답 헤더와 오류 안내](https://openapi.tossinvest.com/openapi-docs/overview.md)상 한도는 바뀔 수 있고 일부 IP는 초당 1회로 제한될 수 있다. 실제 한도·잔량은 `X-RateLimit-*`, 429 대기 시간은 `Retry-After`로 확인한다. [FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)는 반복 대량 주문에 따른 매매 제한을, [약관 제8·9·11조](https://home.tossinvest.com/ko/terms/v2?id=752)는 비정상 조회 부하에 따른 이용 중지·해지와 한도 하향 가능성을 명시한다.
- [인증 명세](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)상 OAuth 클라이언트당 유효 토큰은 하나다. 만료까지 남은 시간은 `expires_in`으로 제공하며 갱신 토큰이 없다. 재발급은 기존 토큰을 무효화한다. [웹소켓 명세](https://openapi.tossinvest.com/openapi-docs/latest/asyncapi.json)상 토큰 만료·교체나 허용 IP 변경도 연결을 끊을 수 있다. 계정당 동시 2연결, 연결당 구독 100건, 선언 초당 5회다. 클라이언트가 180초간 아무것도 보내지 않으면 종료된다.
- [주문 오류 안내](https://openapi.tossinvest.com/openapi-docs/overview.md)는 일반 생성·정정과 지정가 조건 생성·수정에서 1억 원 이상 주문의 금액 인지 확인을 요구한다. 30억 원 상한은 안내의 ‘초과’와 [정정 스키마](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json)의 ‘이상’이 달라 경계값은 미확인이다. [FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)상 일부 상품의 사전 동의 등은 앱에서만 할 수 있다.
- [2026-08-12 시행 약관 제5·6조](https://home.tossinvest.com/ko/terms/v2?id=752)는 본인 인증과 키 관리, 본인 매매 목적의 시세 이용, 제3자 제공·배포 및 상업 이용 금지를 규정한다. [AI 활용 안내](https://home.tossinvest.com/ko/open-api)만으로 외부 서비스별 학습·장기 보관 허용이나 주문 권한 위임까지 확인할 수 없다.
- **공식 모의 환경은 미확인이다.** [REST 서버 목록](https://openapi.tossinvest.com/openapi-docs/latest/openapi.json), [웹소켓 서버 목록](https://openapi.tossinvest.com/openapi-docs/latest/asyncapi.json), [개발자 FAQ](https://openapi.tossinvest.com/openapi-docs/faq.md)에서 별도 모의 계좌·주문 서버·체결 시뮬레이터 이용 절차를 찾지 못했다. 공개 자료만으로 서비스 자체가 없다고 단정할 수 없다.

## Stock Scout에서 확인한 범위

| 근거 | 확인 범위와 한계 |
| --- | --- |
| [공개 CLI](../../scripts/toss.ts)와 [명령 계약](../toss-cli.md) | 시세·봉, 국내·미국 보유, 매수 가능 금액, 거래내역과 일반·조건 주문 목록을 조회한다. [종목 탐색](../../scripts/toss-discovery.ts), 세션·제약, 일봉의 `date` 옵션은 미국 전용이다. 공개 명령에 주문 제출·정정·취소, 웹소켓 구독, 주문 상세·판매 가능 수량·수수료율 조회는 없다. 같은 상태 디렉터리에서 최소 전송 간격은 1초이며 단일 조회는 60초·10회, 일봉 묶음은 최대 20종목·120초·40회다. |
| [주문 초안](../adr/0022-offline-order-draft-validation.md)과 [모의 제출](../adr/0025-mock-only-order-submission.md) | 초안은 오프라인 검토 후 사용자가 앱에 직접 입력한다. [테스트 실행기](../../tests/toss-mock-order.mjs)와 [합성 검사](../../tests/toss-mock-order.test.mjs)는 루프백에서 미국 정규장 시장가 금액 매수·수량 매도, 단일 전송과 접수 후 상세 조회를 다룬다. 토스 모의 서버나 실주문 인수 근거로 사용할 수 없다. |
| [2026-11-07 접근 기록](../toss-access-readiness.md)과 [2026-11-10 전환 기록](../toss-transition.md) | 기존 실제 인수에는 현재가·보유·두 통화의 매수 가능 금액, 첫 시장·계좌 조회와 봉·거래내역·종료 일반 주문의 후속 페이지가 포함된다. [#283의 인수 예외](https://github.com/mochafreddo/stock-scout/issues/283)는 조건주문 다음 페이지와 진행 중 일반·조건 주문 세부 표본을 미관측으로 남겼다. 공급자 강제 조회 전용 권한과 종목별 거래 적격성도 미확인이다. |
| [OCI 보고서 결정과 인수 기록](../adr/0027-oci-ai-investment-report.md) | 미국 주식 후보 알림과 AI 보고서의 실제 예약·조회·수신을 인수한 기록이 있다. 거래 결정과 주문은 사용자 몫이다. 국내·미국 자동 주문, 실체결 대조, 장애 후 복구, 전략 수익성은 이 인수 범위에 포함되지 않는다. |
