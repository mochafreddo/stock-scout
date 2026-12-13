# Codex로 트레이딩 가설 연구하기

1. 실제 계좌와 운용 중인 전략을 열기 전에 연구 주제와 공개 자료의 범위를 정하세요. 보호 파일 접근이 차단된 환경에서 이전 운용 대화와 분리된 새 Codex 대화를 시작하세요.
2. 저장소에서 다음 명령으로 연구 입력을 출력하세요. `codex`의 JSON을 새 대화에 전달해 가설, 평가 조건, 반증 기준과 후속 실험을 받으세요. 공개 공시 절차를 조사하려면 별도 승인 범위에서 `search`의 고정 검색어와 `disclosure`의 공개 EDGAR 주소만 사용하세요.

   ```sh
   node scripts/trading-research.ts request codex
   node scripts/trading-research.ts request search
   node scripts/trading-research.ts request disclosure
   ```

   세 명령은 지정한 요청만 표준 출력에 씁니다. Codex 자료는 독립 생성한 합성 종가 예시입니다. 표본이 작으므로 실험을 설계하는 데만 쓰세요. 토스 자료와 그 파생값, 실제 보유 종목이나 운용 신호에서 고른 검색어, 원자료나 보호 기록의 경로는 대화나 검색에 넣지 마세요. 새 공개 자료도 실제 계좌와 전략에서 독립적으로 선정한 비토스 출처로 한정하세요.
3. 제안한 조건을 검토한 뒤 실험을 시작하기 전에 보호된 로컬 기록에 저장하세요. 실자료를 쓸 수 있도록 별도 승인받았다면 성과 계산과 결과 검토는 보호 환경에서 수행하세요. 실패·중단의 이유와 상반된 의견도 기록하세요. 운용에는 사용자가 채택한 고정 규칙을 사용하세요.

## 실험 이력과 공시 판본 대조하기

저장소 밖의 동기화하지 않는 보호 디렉터리에 소유자만 읽을 수 있는 JSON 파일을 두세요. 예시는 합성 공시와 실패한 실험을 남긴 뒤 다음 실험을 준비하는 경우입니다.

```json
{
  "disclosures": [
    {"filingId": "synthetic-filing", "revisionId": "original", "availableAt": "2026-01-02T14:00:00Z"},
    {"filingId": "synthetic-filing", "revisionId": "amendment", "availableAt": "2026-01-03T14:00:00Z"}
  ],
  "experiments": [
    {
      "id": "run-1",
      "previousId": null,
      "asOf": "2026-01-02T20:00:00Z",
      "hypothesis": "상대 모멘텀을 적용하면 돌파 신호의 오탐이 줄어든다.",
      "conditions": "동일 기간과 종목군에서 적용과 제외를 비교한다.",
      "changeReason": "첫 탐색",
      "filings": [{"filingId": "synthetic-filing", "revisionId": "original"}],
      "outcome": {"status": "failed", "summary": "비교 대상의 완료 일봉이 누락됐다."}
    },
    {
      "id": "run-2",
      "previousId": "run-1",
      "asOf": "2026-01-03T20:00:00Z",
      "hypothesis": "상대 모멘텀을 적용하면 돌파 신호의 오탐이 줄어든다.",
      "conditions": "완료 일봉의 누락을 먼저 확인한 뒤 같은 비교를 반복한다.",
      "changeReason": "첫 실험에서 입력 누락이 발견되어 사전 검사를 추가했다.",
      "filings": [{"filingId": "synthetic-filing", "revisionId": "amendment"}],
      "outcome": null
    }
  ]
}
```

```sh
node scripts/trading-research.ts history /path/to/private/history.json
```

공시가 없으면 `filings`는 빈 배열로 두세요. `availableAt`에는 판본을 실제로 이용할 수 있었다고 확인한 시각을 기록하세요. `asOf` 시점에 이용할 수 있는 최신 판본의 식별자를 적으면 도구가 그 판본의 시각을 함께 출력합니다. 아직 공개되지 않았거나 정정으로 대체된 판본을 인용하면 검사에 실패합니다. 기록에서 확인한 판본 목록을 기준으로 검사하므로 공개 시각의 출처도 보호 환경에 남기세요.

실험마다 고유한 `id`를 사용하고 후속 실험은 `previousId`와 `changeReason`으로 연결하세요. 실험이 끝나면 `outcome`에 `completed`, `failed`, `stopped` 중 하나와 결과 또는 사유를 적으세요. 조건이 바뀌면 기존 실험을 보존하고 새 항목을 추가하세요. `history`의 출력은 보호 환경에서만 확인하세요. 연구는 수동 Codex 대화로 진행하며, OpenRouter 유료 무인 연구는 별도 승인 후 검토하세요.
