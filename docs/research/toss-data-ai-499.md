# 토스증권 자료를 개인 투자 전략에 사용할 때의 조건

확인일은 2026-12-12(KST)이다. [조사 질문 #499](https://github.com/mochafreddo/stock-scout/issues/499)에 따라 공개 약관·공식 안내와 [저장소 기준 커밋](https://github.com/mochafreddo/stock-scout/commit/97db3e88b2b2fc8121256d2e2b1189378d4bd4d9)의 결정을 대조했다. 실제 금융자료를 조회·전송하지 않았고 계정 설정, 개별 계약, 운영 로그도 열람하지 않았다. 이 기록은 법률 자문이나 추가 사용 승인으로 쓸 수 없다.

**개인투자자가 자신의 매매 판단에 AI를 활용하는 용도에는 토스증권의 공식 안내가 있다.** 다만 전략 검증용 시세 데이터베이스를 장기간 쌓거나, 외부 사업자가 입력을 보관·학습·재사용하거나, 파생 결과를 다른 서비스에 전달할 수 있는 범위까지 그 안내로 확정할 수 없다. 판단할 때는 토스증권이 허용한 이용 목적, 사용자가 승인한 자료와 수신자, 수신자가 실제로 데이터를 처리하는 조건을 각각 확인해야 한다.

## 토스증권이 명시한 범위

| 근거 | 확인한 내용 |
| --- | --- |
| [오픈 API 서비스 이용 약관](https://home.tossinvest.com/ko/terms/v2?id=752) 2026-08-12 개정판 제3조, 제5조 제2~4항 | 시세·계좌·잔고·거래내역 조회 등이 약관의 적용 대상이다. 국내외 주식 **시세정보**는 개인투자자 본인의 매매에만 이용할 수 있고 제3자 제공·배포와 상업적 이용은 금지된다. 앱키·시크릿키를 타인에게 빌려주거나 위임·양도·누설해서는 안 된다. 법인은 서비스 대상에서 제외된다. |
| [개발자 FAQ의 데이터 이용 정책](https://openapi.tossinvest.com/openapi-docs/faq.md) | API로 받은 **정보 전반**의 목적을 본인 매매로 한정하고 비상업적 제3자 배포도 금지한다. 약관 제5조 제3항이 시세를 특정한다고 해서 계좌·종목·순위 자료를 자유롭게 배포할 수 있다고 해석할 근거가 없다. |
| [같은 약관](https://home.tossinvest.com/ko/terms/v2?id=752) 제8~9조, 제11조, 제13조 | 비정상 조회로 인한 부하는 이용 중지 사유이며, 부하가 3회 이상 발생한 경우 등을 해지 사유로 든다. 호출 제한은 조정될 수 있다. 거래기록을 10년간 보존하는 주체는 토스증권이다. 고객이 시세를 10년간 저장해도 된다는 근거로 쓸 수 없다. |
| [고객센터 FAQ](https://p.tossinvest.com/ko/faq?tab=416)와 [공식 출시 안내](https://p.tossinvest.com/ko/news-room/detail?id=52615) | 사용자가 선택한 앱이나 AI 도구로 시세와 잔고·포트폴리오를 조회하는 사례와 ChatGPT·Claude 등 외부 모델 연동을 안내한다. 특정 중개사와 그 하위 사업자의 저장·학습·재전송 조건이나 제3자 제공 금지의 예외 요건을 열거하지 않는다. |

### 전략 연구·검증·운용에 적용한 해석

아래는 위 약관과 FAQ를 [프로젝트 접근 조건](../toss-access-readiness.md)에 비추어 판단한 결과다. 토스증권이 파생 자료의 종류별로 유권해석을 내렸다는 의미는 없다.

| 용도와 자료 | 판단과 남은 확인 사항 |
| --- | --- |
| 연구 중 필요한 시세·일봉·순위 조회와 즉석 계산 | 본인 매매를 위해 비공개로 추세나 수익률을 계산하는 것은 안내된 목적과 부합한다. 다른 사람에게 전략을 제공하거나 판매하는 용도로 확대할 근거는 없다. |
| 검증용 원본·수정 일봉, 시점별 순위와 계좌 스냅샷 축적 | 반복 조회와 장기 보관은 각각 판단해야 한다. 호출 한도 안의 수집도 로컬 DB, OCI 볼륨, 백업, 동기화 사본의 허용 기간·삭제 조건을 정해 주지 않는다. 백테스트용 대량 축적·재사용에 대한 명시적 조건은 확인하지 못했다. |
| 계좌와 결합한 검증·운용 | 보유 수량·평균매수가·평가액·가용 현금·거래내역은 계좌번호를 가려도 개인의 투자 상태를 드러낸다. 계좌 평가액에 시세가 포함될 수 있다. 보유 조회 승인을 거래내역 보존이나 전체 계좌를 쓰는 모델 학습에 적용할 수 없다. |
| 가공 자료, 전략 신호와 검증 결과 | 기준가와 등락률을 함께 주면 특정 시점의 가격을 추정할 수 있다. 종목별 신호·순위나 보유 목록을 담은 보고서도 원자료나 투자 상태를 드러낼 수 있다. 종목과 시점을 뺀 집계 성과도 원자료 복원 가능성이 낮다는 이유만으로 제3자 제공 제한에서 제외된다는 규정은 찾지 못했다. 모델 학습용 표본·가중치의 취급 역시 미확인이다. |
| 개인용 보고서 운용 | 본인만 읽어도 클라우드 저장소, 모델 사업자, 중개사, 검색 사업자, 메시지 서비스는 서로 다른 처리 경로다. 각 경로에서 처리하는 입력·출력·로그와 재사용 조건을 구분해야 한다. 실주문은 [별도 결정 대상](../adr/0025-mock-only-order-submission.md)이다. |

## 사용자가 앞서 결정한 범위

1. [#278 전환 명세](https://github.com/mochafreddo/stock-scout/issues/278)와 [#283 결정 기록](https://github.com/mochafreddo/stock-scout/issues/283#issuecomment-6686267791)은 금융 원문을 별도 파일·로그에 기본 저장하지 않고, 토스증권의 허용 확인 전에는 원문과 요약·가공 결과의 외부 AI 전달을 보류했다. 수동 복사에도 같은 기준을 적용했다.
2. [#294 접근 준비 기록](../toss-access-readiness.md)과 [#297·#298 전환 기록](../toss-transition.md)에 따르면 사용자는 공식 AI 안내를 근거로 개인 투자용 비공개 조회·분석을 진행하기로 했다. 당시 기본 계좌의 보유·매수 가능 금액 조회 준비와 공급자가 조회 전용 권한을 보장하지 않는 한계 수용, 이후 환경별 검증이 구분된다. Codex는 직접 확인했고 dots는 사용자 보고였다. 새 계좌·소비 환경·저장·전송 범위에는 [별도 승인 조건](../toss-agent-usage.md)이 남아 있다.
3. [ADR 0026](../adr/0026-colocate-candidate-alert-worker.md)의 OCI 후보 알림은 시장 자료를 이용한 개인 채팅 발송이다. 이후 [ADR 0027](../adr/0027-oci-ai-investment-report.md)은 OpenAI 직접 호출 설계와 OpenRouter를 거쳐 Anthropic에만 보내는 운영 준비 결정을 구분한다. 해당 보고서는 미국 시장 순위·일봉·시세와 실적 일정 등을 다루고 계좌 입력을 미국 보유 종목·수량·평균매수가·평가액과 USD 현금 기반 매수 가능 금액으로 제한한다. 계좌 식별자·자격 증명·거래 및 주문내역은 제외한다. 지정 텔레그램 개인 채팅에는 승인된 보고서 항목만 보낸다.

[보고서 요청 코드](../../scripts/investment-report.ts)는 수집한 [시장·계좌 자료](../../scripts/investment-report-market.ts)를 입력으로 두 경로 모두에 `store: false`를 지정한다. OpenRouter 경로는 `anthropic/claude-fable-5.2`와 Anthropic만 지정하고 대체 제공자를 차단한다. 이 소스에서 확인되는 것은 요청 구성까지다. 실제 계정의 설정, 특정 회차의 처리 사업자, 신규 연구 자료의 전송 승인은 이 코드로 입증할 수 없다.

## 수신 서비스별 처리 조건

### OpenAI Codex

[Codex 실행 구조](https://openai.com/index/unrolling-the-codex-agent-loop/)에서 도구 출력은 다음 모델 입력에 포함될 수 있다. 로컬 CLI가 출력한 금융 JSON을 원격 모델이 읽으면 외부 전송이 발생한다. [인증 방식](https://developers.openai.com/codex/auth)에 따라 개인 ChatGPT, 조직 워크스페이스, API 키를 구분해야 한다.

- [모델 개선 정책](https://help.openai.com/en/articles/5722486-how-your-data-is-used-to-improve-model-performance)에 따르면 개인 ChatGPT의 학습 설정이 Codex 대화에도 적용된다. 학습을 꺼도 직접 피드백을 보내면 해당 대화가 학습에 쓰일 수 있다. Business·Enterprise·Edu 및 API는 기본적으로 입력·출력을 일반 모델 개선에 쓰지 않는다.
- [ChatGPT 앱의 Codex 대화 관리](https://help.openai.com/en/articles/20001333-archiving-and-deleting-codex-chats-in-the-chatgpt-app)에서 보관 처리한 대화도 삭제 전까지 남는다. 삭제 시 원칙적으로 30일 이내 영구 삭제 예정이며 이미 계정과 분리된 비식별 자료, 안전·보안·법적 보존 등 예외가 있다. [CLI의 `--ephemeral`](https://developers.openai.com/codex/noninteractive/)은 세션 파일의 로컬 디스크 기록을 제어한다. 별도 실행기의 로그, 원격 처리와 보관 조건은 각각 확인해야 한다.

### OpenAI API 직접 호출

[개인 이용약관](https://openai.com/policies/row-terms-of-use/)과 [서비스 계약 제4조](https://openai.com/policies/services-agreement/) 모두 입력에 필요한 권한을 이용자가 확보하도록 한다. [API 데이터 관리 안내](https://developers.openai.com/api/docs/guides/your-data)에서 일반 모델 학습은 명시적으로 공유에 참여한 경우를 제외하고 기본적으로 꺼져 있다. 다만 [안전성 평가 정책](https://help.openai.com/en/articles/5722486-how-your-data-is-used-to-improve-model-performance)에 따르면 보관 조건을 변경하지 않았고 영업팀이 관리하지 않는 일부 API 고객의 콘텐츠는 별도 참여 없이도 안전 분류기 학습과 평가에 쓰일 수 있다.

- [Responses API의 기본 응답 저장 기간](https://developers.openai.com/api/docs/guides/your-data)은 최소 30일이다. `store: false`는 이 응답 저장을 끄지만 입력·응답을 포함할 수 있는 악용 모니터링 로그는 기본 최대 30일간 남을 수 있다. 법적 의무나 피해 방지를 위해 더 길어질 수 있다.
- [같은 안내의 엔드포인트별 예외](https://developers.openai.com/api/docs/guides/your-data)에 따르면 Zero Data Retention(ZDR)과 Modified Abuse Monitoring은 사전 승인과 조직·프로젝트별 적용 확인이 필요하다. 백그라운드 처리, 프롬프트 캐시, 파일, 외부 도구에는 별도 보관 조건이 있다. 실제 프로젝트의 적용 설정과 사용 기능은 미확인이다.

### OpenRouter와 추론 제공자

[OpenRouter 약관 제5~6절](https://openrouter.ai/terms)은 사용자가 모델별 조건과 입력 권한을 확인하도록 하고, 서비스 운영에 필요한 처리와 익명화한 입력의 통계 분류에 관한 이용권을 규정한다. [데이터 수집 안내](https://openrouter.ai/docs/guides/privacy/data-collection)에 따르면 비공개 입출력 로깅과 제품 개선용 공유는 기본적으로 꺼져 있다. 요청 메타데이터는 저장하며 일부 입력은 분류한다. 법적 보존 및 안전 목적의 예외가 있다.

[ZDR 안내](https://openrouter.ai/docs/guides/features/zdr)에 따르면 요청에 `zdr: true`를 넣어도 계정이나 관리 정책에서 Safety Retention을 허용하면 악용 방지를 위해 입력·응답을 보관하는 경로가 선택될 수 있다. `ZDR only`는 이런 경로를 제외하며 검색 도구에는 적용되지 않는다. [Fable 5.2 안내](https://openrouter.ai/anthropic/claude-fable-5.2)는 해당 경로의 안전 모니터링 보관과 ZDR 미지원을 명시한다. [Anthropic의 직접 API 정책](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention)은 이 모델에 30일 보관 요건과 별도 기업용 예외를 설명한다. 이를 중개 경로 전체의 삭제 기한으로 적용할 근거는 없다. 무보관이 필수라면 기존 보고서 경로가 그 조건을 충족한다고 볼 수 없다.

### 검색어와 외부 조회

| 경로 | 공개 문서에서 확인한 처리 |
| --- | --- |
| [ChatGPT 검색](https://help.openai.com/en/articles/9237897-chatgpt-search) | 대화와 활성화된 메모리를 반영해 검색어를 다시 만들고 여러 검색 사업자에게 보낼 수 있다. 대략적인 위치를 공유할 수 있으며 해당 검색을 위해 IP 자체나 ChatGPT 계정 정보를 전달하지 않는다고 설명한다. 검색어 내용은 별개다. |
| [OpenAI Responses 웹 검색](https://developers.openai.com/api/docs/guides/tools-web-search) | `web_search`는 기본적으로 실시간 웹에 접근한다. `external_web_access: false`는 캐시·색인만 사용하며 `web_search_preview`는 이 값을 무시한다. 캐시 검색에도 OpenAI 요청은 발생한다. ChatGPT 검색의 제휴 조건을 다른 API나 Codex에 그대로 적용할 수 없다. |
| [OpenRouter 웹 검색](https://openrouter.ai/tool/web-search/) | 모델이 검색어와 호출 여부를 정하며 선택한 엔진과 경로에 따라 제공자 자체 검색이나 Exa 등이 쓰일 수 있다. 제3자 검색의 보관·재사용 조건은 추론 요청의 ZDR과 별도로 확인해야 한다. |
| [Google 검색](https://policies.google.com/privacy?hl=ko)과 [Bing 검색](https://www.microsoft.com/en-us/privacy/privacystatement) 직접 이용 | Google은 검색어와 기기·활동 정보를 수집하고 설정에 따라 검색 기록을 계정에 저장할 수 있다. Bing은 검색 내용과 IP·위치·식별자 등을 처리하며 검색 기록을 지워도 별도 로그가 남을 수 있다. 이는 직접 이용 사례로, 특정 AI의 실제 검색 경로는 확인하지 않았다. |

공개 기업명을 독립적으로 찾아 IR 공시를 확인하는 경우와 토스 보유 목록에서 추린 종목을 한꺼번에 검색하는 경우에는 노출되는 정보가 다르다. 후자는 수량·평단을 빼도 관심·보유 후보군을 드러낼 수 있다. 실제 계좌 조건, 시세표, 신호·순위 또는 요약을 검색어에 넣는 행위도 외부 전송으로 판단할 필요가 있다. 현재 [실적 일정 조회 코드](../../scripts/candidate-earnings.ts)는 SEC 회사 식별자와 공시 URL을 사용한다. 이 경로를 일반 검색 서비스 이용 승인으로 확대할 근거는 없다.

## 추가로 확인할 질문

- **토스증권에 확인할 사항**은 본인 매매용 과거 자료의 반복 수집·로컬 및 클라우드 보존·백업·삭제 조건, 시장별 추가 계약, 원자료를 복원할 수 없는 검증 통계의 취급이다. 본인만 보는 외부 AI 분석에서 중개·추론·안전 로그·학습·검색 재전송 중 어디까지 제3자 제공으로 보는지도 자료 종류별로 확인해야 한다.
- **사용자와 서비스별로 확인할 사항**은 기존 목적과 달라지는 전략 연구·검증·운용 범위, 허용할 입력·결과·수신자, 계정별 공유·학습·보존·삭제 설정과 예외, 새 저장소와 보존 기한이다. 기존 승인 안에서는 [에이전트 사용 지침](../toss-agent-usage.md)을 따른다. 미확인 범위의 검증에는 실제 값이나 그 요약을 포함하지 않은 합성 자료를 쓸 수 있다.
