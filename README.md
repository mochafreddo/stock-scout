# Stock Scout

Stock Scout는 AI 에이전트가 사용자의 종목 탐색과 매수·매도 검토를 지원할 때 사용하는 로컬 조회 도구입니다. 토스 Open API의 시장·계좌 자료를 개별 명령으로 조회하고 구조화된 JSON으로 제공합니다. 외부 AI 에이전트가 조회 순서와 분석·추천을 맡고, CLI는 요청한 자료의 조회·검증·시점 표시·오류 처리를 맡습니다. 주문은 사용자가 직접 판단하고 실행합니다.

## 시작하기

1. [실행 환경과 합성 실행 안내](docs/getting-started.md)를 확인하세요.
2. `node scripts/toss.ts --help`로 명령을 찾고 [CLI 레퍼런스](docs/toss-cli.md)에서 인수를 확인하세요.
3. 실제 조회는 [접근 조건](docs/toss-access-readiness.md)과 해당 계좌·소비 환경의 승인 범위 안에서 실행하세요. Codex·dots는 [에이전트 사용 지침](docs/toss-agent-usage.md)을 따릅니다.

stdout은 버전이 있는 JSON입니다. `success`는 종료 코드 0, `partial`은 2, `error`는 1입니다. 부분 결과의 다음 페이지와 미확인을 확인하고, 조회 시각을 자료 갱신 시각으로 해석하지 마세요.

## 문서

<a name="문서-생성-스킬"></a>
<a name="qa-스킬"></a>
<a name="커밋푸시-검사"></a>
<a name="프로젝트-스킬-검사"></a>

운영 안내, 개발 절차와 검증 이력은 [문서 색인](docs/README.md)에서 찾을 수 있습니다. 스킬과 Git 훅은 [개발 안내](docs/development.md)에서 확인하세요.

## 라이선스

[MIT](LICENSE)
