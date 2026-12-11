# OCI 주봉 후보 알림 운영 안내

미국 거래일 21:00 KST에 토스 시장 자료로 만든 후보 보고서를 지정한 텔레그램 개인 채팅에서 받는 절차입니다. [운영 인수 이슈](https://github.com/mochafreddo/stock-scout/issues/475)에 OCI 합성 실행, 운영 전환 승인, 실제 예약 조회와 사용자 수신 근거를 각각 기록하세요. 이 안내를 작성한 시점에는 모두 미검증입니다. 기존 공유 CI 실행기는 그대로 두고 알림 전용 서비스 계정과 작업 디렉터리를 사용하세요.

## 1. OCI에서 실자료 없이 예약 환경 확인

설치된 릴리스를 기준으로 증분 Git 번들을 옮길 때는 OCI의 임시 체크아웃에서 먼저 검증하세요. `BASE_RELEASE`와 `BUNDLE`에는 각각 설치된 기준 체크아웃과 전송한 번들의 절대 경로를, `BASE_SHA`와 `FULL_SHA`에는 검증한 기준 커밋과 대상 커밋의 전체 SHA를 지정하세요. `BUNDLE_REF`에는 번들에 담긴 대상 브랜치의 `refs/heads/...` 전체 이름을 지정하세요.

```sh
staging=$(mktemp -d) &&
  git init -q "$staging" &&
  git -C "$staging" fetch --no-tags --update-shallow "$BASE_RELEASE" \
    "$BASE_SHA:refs/heads/verified-deploy-base" &&
  git -C "$staging" bundle verify "$BUNDLE" &&
  git -C "$staging" fetch --no-tags "$BUNDLE" "$BUNDLE_REF" &&
  test "$(git -C "$staging" rev-parse FETCH_HEAD)" = "$FULL_SHA" &&
  git -C "$staging" checkout --detach "$FULL_SHA" &&
  git -C "$staging" branch -d verified-deploy-base &&
  changes=$(git -C "$staging" status --porcelain) &&
  test -z "$changes"
```

`--update-shallow`와 임시 브랜치는 얕은 기준 체크아웃에서도 Git이 번들의 선행 커밋을 확인할 수 있게 합니다. 위 명령이 모두 성공하면 `staging`의 체크아웃을 읽기 전용 릴리스로 설치하세요. 실패하면 설치를 중단하고 기준 커밋과 번들을 대조하세요.

조회 CLI와 알림 작업을 함께 검증한 **같은 커밋**을 읽기 전용 체크아웃으로 준비하세요. 아래 `FULL_SHA`를 그 커밋의 전체 SHA로, `/opt/node/bin/node`를 [저장소 지정 버전](../mise.toml)의 실제 실행 파일 절대 경로로 바꾸세요. 작업 디렉터리에서 `git rev-parse HEAD`와 `git status --porcelain`으로 SHA 일치와 변경 없음, 절대 경로의 `node --version`으로 버전을 확인하세요.

OCI 호스트 작업 승인을 받은 뒤 실제 타이머와 같은 시간대·서비스 사용자·작업 디렉터리·Node 경로에서 **합성 전용 서비스**를 한 번 예약하세요. 운영 비밀 파일이나 운영 상태 디렉터리를 연결하지 말고 외부 네트워크를 차단하세요. 아래 세 줄을 합성 서비스의 `Type=oneshot`에 순서대로 지정하세요. 준비 점검용으로 서비스 사용자 소유의 저장소 밖 합성 `TOSS_STATE_DIR`(0700)과 더미 `clientId`·`clientSecret`만 담은 `credentials.json`(0600)을 준비하세요. 마지막 테스트는 시장 CLI와 텔레그램 응답을 대체하고 발송 시도를 자체 임시 디렉터리에 격리합니다.

```ini
ExecStart=/opt/node/bin/node --input-type=commonjs -e "process.exitCode = require('node:child_process').spawnSync(process.execPath, ['--version'], {env: {}, stdio: 'inherit'}).status ?? 1"
ExecStart=/opt/node/bin/node scripts/toss.ts readiness
ExecStart=/opt/node/bin/node --test "--test-name-pattern=private message distinguishes an empty evaluation" tests/candidate-telegram.test.mjs
```

첫 명령은 같은 Node 실행 파일을 빈 환경으로 자식 프로세스에서 구동합니다. 자식이 시작되지 않거나 동적 라이브러리 오류가 나면, 서비스 안에서 필요한 라이브러리를 찾을 수 있는지 확인하세요. 예를 들어 Linux ARM64에서 `libatomic.so.1`을 찾지 못했다면 부모의 `LD_LIBRARY_PATH`에만 의존하는 설정을 점검하세요.

예약 발동 시각과 SHA를 대조하고, 자식 Node의 버전 출력과 종료 코드 0, 준비 점검의 `ready`와 종료 코드 0, 마지막 테스트 통과를 확인하세요. Linux 부팅 정보와 시간 네임스페이스를 서비스에서 읽지 못해 `CLOCK_UNCERTAIN`이 나오면 [준비 점검](toss-cli.md#로컬-조회-준비-점검)의 원인부터 확인하세요. 운영 명령에서 `--send`만 빼도 시장 조회와 실적 탐색은 실행되므로 합성 점검에는 위 명령을 사용하세요.

## 2. 운영 승인과 Mac 인계

1. 토스에서 허용한 OCI 송신 IP와 실제 고정 송신 경로를 대조하세요. 토스 시장 조회·토큰 발급, 공개 SEC 공시 조회와 연락처가 포함된 User-Agent 전송, 지정한 텔레그램 개인 채팅으로 보낼 종목·근거·자료 시각·실적 일정의 범위를 각각 확인하세요. 증거 보관 위치·기간과 자격 증명 보관 위치까지 합의한 뒤 별도 운영 승인을 받으세요. 계좌·보유·주문 자료는 범위 밖입니다. [접근 준비 기록](toss-access-readiness.md)
2. 그때까지 Mac의 기존 이용을 유지하세요. 전환 시각에는 같은 토스 클라이언트를 쓰는 Mac의 Dot 예약·터널·수동 조회 등 새 호출을 멈추고 진행 중인 조회와 토큰 갱신이 끝났는지 확인하세요. 이후 OCI 한 곳에서만 실조회·갱신을 시작하세요. Mac의 토큰·잠금·부팅 시계 상태를 OCI로 복제하지 마세요. 기존 발급 결과 미확인이나 호출 대기가 남았으면 [인증 상태 복구 안내](auth-recovery.md)에 따라 해소할 때까지 전환을 보류하세요.
3. OCI 서비스 계정에 승인된 저장소 밖 비동기화 경로를 준비하세요. `TOSS_STATE_DIR`와 `STOCK_SCOUT_ALERT_STATE_DIR`는 서비스 계정 소유의 0700 영구 디렉터리이며 심볼릭 링크를 거치지 않는 절대 경로여야 합니다. 토스 디렉터리의 `credentials.json`은 0600으로 보관하세요. 알림 디렉터리는 거래일별 발송 시도 기록을 보존하므로 재시작·배포 때도 같은 경로를 사용하세요.
4. 예시의 `EnvironmentFile`에는 `TELEGRAM_BOT_TOKEN`, 지정한 개인 채팅의 양의 정수 `TELEGRAM_CHAT_ID`, SEC 요청에 사용할 승인된 `STOCK_SCOUT_SEC_USER_AGENT`를 설정하세요. 연락처 설정이 없으면 실적 일정은 `SEC_CONTACT_UNCONFIGURED`로 남습니다. 이 파일은 저장소 밖에서 서비스 관리자만 읽는 0600으로 두세요. 키·토큰·채팅 ID·연락처를 유닛 본문, 명령 인수, 운영 기록이나 공유 로그에 넣지 마세요. 운영 환경에서 합성 CLI 경로(`STOCK_SCOUT_MARKET_CLI`)와 테스트용 `NODE_OPTIONS`가 설정되지 않았는지 확인하세요.

### 키와 토큰 받기

새 OpenRouter 키는 [키 관리 페이지](https://openrouter.ai/ko/workspaces/default/keys)에서 OCI 전용으로 만들도록 안내하세요. 기존 텔레그램 토큰은 [BotFather](https://t.me/BotFather)의 `/mybots`에서 지정한 봇을 선택해 열도록 안내하세요. 사용자가 키나 토큰을 준비했다고 알리면 보안 입력란을 열고 값만 받으세요. 입력 시간이 만료되면 사용자가 다시 준비됐다고 알린 뒤 새 입력란을 여세요. 확인한 OpenRouter 키는 `OPENROUTER_API_KEY`로 투자 보고서의 보호된 서비스 환경에 보관하세요. [OpenRouter 운영 경로](adr/0027-oci-ai-investment-report.md#openrouter-운영-경로)

### 기존 텔레그램 봇 연결

1. 보안 입력란으로 받은 토큰을 [`getMe`](https://core.telegram.org/bots/api#getme)로 확인하세요. 응답의 `@username`이 사용자가 지정한 봇과 일치할 때 기존 보호 파일에 토큰을 저장하세요.
2. 사용자가 알림을 받을 봇과의 개인 채팅에 이번에 만든 일회용 확인 문구를 한 번 보내게 하세요. 봇이 받은 메시지 중 `chat.type`이 `private`이고 본문이 확인 문구와 정확히 일치하는 메시지 하나를 확인한 뒤 같은 보호 파일에 그 채팅 ID를 저장하세요. 일치하는 메시지가 없거나 여러 건이면 설정을 보류하세요. 수신 웹훅이 활성화된 봇은 기존 수신 경로에서 확인하세요. [Telegram 업데이트 수신 안내](https://core.telegram.org/bots/api#getting-updates)

## 3. 예약과 수동 실행

아래는 운영 승인 뒤 구성할 시스템 서비스 `stock-scout-candidate-alert.service`와 타이머 `stock-scout-candidate-alert.timer` 예시입니다. 경로와 서비스 계정은 예시입니다. 서비스 표준 출력에는 보고서 JSON이 담기므로 출력 파일을 서비스 전용 0700 디렉터리에 0600으로 미리 준비하세요. 파일 내용은 다음 실행 때 덮어쓰므로 인수 근거는 승인한 항목만 따로 기록하세요.

```ini
[Unit]
Description=Stock Scout candidate alert
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=stock-scout-alert
UMask=0077
WorkingDirectory=/opt/stock-scout/releases/FULL_SHA
Environment=TOSS_STATE_DIR=/var/lib/stock-scout-alert/toss
Environment=STOCK_SCOUT_ALERT_STATE_DIR=/var/lib/stock-scout-alert/attempts
EnvironmentFile=/etc/stock-scout-alert/telegram.env
ExecStart=/opt/node/bin/node /opt/stock-scout/releases/FULL_SHA/scripts/candidate-alert.ts --send
StandardOutput=truncate:/var/lib/stock-scout-alert/last-report.json
Restart=no
```

```ini
[Unit]
Description=Stock Scout at 21:00 Korea time

[Timer]
OnCalendar=*-*-* 21:00:00 Asia/Seoul
AccuracySec=1s
Persistent=false
Unit=stock-scout-candidate-alert.service

[Install]
WantedBy=timers.target
```

호스트에서 `systemd-analyze calendar '*-*-* 21:00:00 Asia/Seoul'`로 다음 발동 시각을 확인하세요. 타이머는 매일 깨우고 CLI가 뉴욕 거래일과 명시적 휴장을 판별합니다. 타이머가 비활성인 동안 놓친 회차를 다시 켤 때 소급 실행하지 않습니다. 승인된 수동 실행도 `systemctl start stock-scout-candidate-alert.service`를 사용해 예약과 같은 명령·상태를 공유하세요. 운영 인수 회차는 타이머가 직접 시작하도록 두세요. [systemd 시간 표현식](https://www.freedesktop.org/software/systemd/man/latest/systemd.time.html) · [systemd 타이머](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html)

### 이미 설치된 두 서비스의 재배포

`stock-scout-candidate-alert.service`와 `stock-scout-investment-report.service`를 같은 커밋으로 갱신하세요. 타이머의 실행 상태와 부팅 시 활성화 설정을 유지하세요. 운영 상태 디렉터리와 자격 증명 설정은 그대로 사용하세요.

보호된 릴리스의 SHA는 서비스의 유효한 `WorkingDirectory`가 승인된 읽기 전용 릴리스인지 확인한 뒤 조회하세요. 관리자 권한이 필요한 경우, 승인 범위의 절대 경로를 `release`에 넣으세요. `sudo -n realpath -- "$release"`의 출력이 `release`와 일치하는지 확인한 뒤 `sudo -n git -c safe.directory="$release" -C "$release" rev-parse HEAD`를 실행하세요. 경로 또는 SHA 조회에 실패하거나 결과가 예상값과 다르면 전환을 보류하세요.

아래 절차는 기존 릴리스와 두 drop-in을 확인한 뒤 실행합니다. 두 서비스 모두 `90-stock-scout-release.conf` 하나만 drop-in으로 사용한다면 검토한 로컬 커밋의 [릴리스 전환 스크립트](../scripts/oci-release-switch.sh)를 OCI로 전달해 다음과 같이 실행하세요. 기대하는 번들 SHA-256은 전송 전에 발행한 번들에서 구하세요. `BASE_SHA`와 `FULL_SHA`에는 각각 확인한 설치본과 게시한 대상의 전체 SHA를 지정합니다.

전송 전에는 저장소에서 다음 명령으로 대상 커밋의 스크립트를 전용 임시 디렉터리 `LOCAL_STAGE`에 꺼내세요.

```sh
git show "${FULL_SHA}:scripts/oci-release-switch.sh" > "$LOCAL_STAGE/oci-release-switch.sh"
```

OCI에 접속한 상태에서는 아래 명령을 실행하세요.

```sh
sudo -n /bin/bash /absolute/path/oci-release-switch.sh "$BASE_SHA" "$FULL_SHA" "$BUNDLE_REF" "$BUNDLE" "$BUNDLE_SHA256"
```

로컬에서 SSH로 실행하고 배포 인자를 실행 기록에 남길 때는 다음 명령을 기록 도구에 전달하세요. `OCI_HOST`에는 승인된 SSH 대상, `SWITCH`와 `BUNDLE`에는 전송한 파일의 OCI 절대 경로를 지정하세요. 이 예제의 경로와 번들 참조 이름에는 영문자, 숫자, 점, 밑줄, 하이픈, 슬래시를 사용하세요.

```sh
ssh -o BatchMode=yes "$OCI_HOST" \
  "sudo -n /bin/bash '$SWITCH' '$BASE_SHA' '$FULL_SHA' '$BUNDLE_REF' '$BUNDLE' '$BUNDLE_SHA256'"
```

스크립트는 번들 검증부터 네트워크가 격리된 합성 점검, 두 drop-in 교체, 설정 및 SHA 재확인까지 수행합니다. 성공하면 `DEPLOYED`와 백업 경로를 출력합니다. `ROLLBACK_VERIFIED`가 표시되면 기존 설정을 확인한 상태입니다. 어느 쪽이든 기존 파일을 복원하지 못하면 설정이 섞인 채 적용되지 않도록 `daemon-reload`를 생략합니다. 스크립트가 끝난 뒤에 수동으로 복구하세요. 강제 중단이나 `ROLLBACK_UNVERIFIED` 뒤에는 백업 경로를 보존하고 아래 5단계에 따라 두 유닛의 유효한 설정을 확인하세요. 합성 점검을 통과한 준비 릴리스도 두 유닛이 이전 설정을 가리키고 있다면 다음 시도에서 검증해 재사용할 수 있습니다.

스크립트가 적용되지 않는 초기 설치 또는 복구에는 다음 절차를 사용하세요.

1. 두 서비스의 유효한 설정을 확인하세요. `systemctl show`에서 `FragmentPath`, `DropInPaths`, `WorkingDirectory`, `ExecStart`, `ActiveState`를 확인하고, 각 타이머의 `ActiveState`, `UnitFileState`, `NextElapseUSecRealtime`을 기록하세요. 기존 릴리스 경로와 SHA는 서비스별로 기록하세요. 실행 중인 서비스가 있거나 다음 예약 전에 검증과 복구를 마칠 시간이 부족하면 다른 작업 시간대를 잡으세요.
2. [번들 검증 절차](#1-oci에서-실자료-없이-예약-환경-확인)로 게시를 확인한 전체 SHA를 읽기 전용 릴리스로 설치하세요. 새 릴리스에서 `sudo ./scripts/oci-synthetic-preflight.sh`를 실행하세요. [합성 점검 명령](../scripts/oci-synthetic-preflight.sh)은 각 유닛의 서비스 계정, Node 실행 파일 및 전용 로더 캐시 마운트를 읽어 네트워크가 격리된 임시 서비스에 적용합니다. 빈 환경의 자식 Node와 두 보고서의 합성 검사가 통과한 뒤 경로를 전환하세요.
3. 각 서비스의 릴리스 경로 drop-in인 `90-stock-scout-release.conf`를 관리자만 접근하는 위치에 백업하세요. 파일이 없으면 그 상태를 기록하세요. 두 서비스의 `WorkingDirectory`와 `ExecStart`의 스크립트 경로를 같은 새 릴리스로 바꾸세요. `ExecStart`를 drop-in에서 재정의할 때는 빈 `ExecStart=`로 기존 정의를 지운 뒤 새 명령을 적고, 각 서비스의 Node 경로와 인수를 그대로 사용하세요. 두 파일을 모두 준비한 뒤 각각 같은 디렉터리에서 이름을 바꿔 교체하세요.
4. 두 유닛을 `systemd-analyze verify`로 검사하고 통과하면 `systemctl daemon-reload`를 실행하세요. 두 서비스의 유효한 `WorkingDirectory`와 `ExecStart`가 새 릴리스를 가리키는지, 그 체크아웃의 HEAD가 목표 SHA인지, 두 타이머의 실행 상태와 부팅 시 활성화 설정이 기록과 일치하는지 확인하세요. 활성 타이머의 다음 발동 시각도 확인하세요.
5. 전환이 중단되거나 확인에 실패하면, 한쪽만 교체됐더라도 배포 직전 기록을 기준으로 두 서비스의 drop-in을 확인하세요. 바꾼 파일은 서비스별 백업으로 복원하고, 이전에 없던 파일은 이번에 추가한 파일만 제거하세요. `systemctl daemon-reload`를 실행한 뒤 두 서비스의 유효한 경로와 SHA, 타이머 상태가 각각 이전 기록과 일치하는지 확인하세요. 중단 중 실제 회차가 실행됐을 가능성이 있으면 아래의 발송 기록 확인 절차를 따르세요.

## 4. 실회차 인수와 복귀

발송 결과는 다음 실행이 덮어쓰기 전에 해당 유닛의 유효한 `StandardOutput` 파일에서 확인하세요. 같은 거래일의 결과에서 아래 발송 확인에 필요한 필드만 읽고 기록하세요.

| 확인할 항목 | 승인한 미국 거래일에 남길 근거 |
| --- | --- |
| OCI 예약 발동 | 타이머의 실제 발동 시각(KST), 해당 서비스 실행 시각·종료 코드, 실행 당시 체크아웃 전체 SHA·Node 절대 경로를 대조하세요. 보호된 릴리스의 SHA는 [위 조회 절차](#이미-설치된-두-서비스의-재배포)를 따르세요. 수동 실행은 별도로 표시하세요. |
| 실제 시장 조회 | 운영 환경에서 해당 회차의 뉴욕 거래일과 보고 시각, 실제 공급자 응답에서 확보한 순위 집계 시각 또는 일봉 조회 시각·범위 등 승인한 최소 근거를 확인하세요. 시각 누락, 일부 보류, 조회 실패는 그대로 기록하세요. 서비스 기동만으로 성공 처리하지 마세요. |
| 투자 보고서 모델 | 운영 제공자 설정과 실행 커밋을 대조해 지정 모델의 요청 경로를 확인하세요. `status: analyzed`는 검증된 응답을 처리한 상태입니다. 실제 처리 모델을 공급자 기록에서 대조했는지는 별도로 기록하세요. |
| 후보 알림 발송 | `delivery.status`를 확인하세요. `delivery.previouslyAttempted: true`는 기존 발송 시도 기록입니다. |
| 투자 보고서 발송 | `tradeDate`, 최상위 `status`, `delivery`를 확인하세요. `status: analyzed`와 `delivery: accepted`를 함께 확인하면 이번 회차의 분석과 API 수락이 확인됩니다. `status: previously_attempted`는 기존 발송 시도 기록입니다. |
| 실제 수신 | 사용자가 휴대전화의 지정한 개인 채팅에서 해당 뉴욕 거래일·보고 기준 시각의 메시지를 직접 확인한 시각을 따로 기록하세요. 확인 전에는 수신 미검증입니다. |

두 서비스에서 `accepted`는 지정한 개인 채팅에 대한 API 수락입니다. 종료 코드 2는 일부·전체 평가 보류를 뜻할 수 있으므로 발송 결과와 함께 확인하세요.

`unknown`이면 전송 요청 전 중단, 응답 유실, 수락 후 기록 실패를 구별할 수 없습니다. 거래일의 `.attempt` 파일을 지우거나 다른 상태 경로로 재발송하지 말고 사용자에게 해당 채팅의 수신 여부를 확인하세요. `rejected`도 같은 날 자동 재시도하지 않습니다. `MARKET_CLOSED`로 건너뛴 날은 실제 수신 인수에 사용할 수 없습니다.

복귀할 때는 OCI 타이머와 수동 호출을 먼저 중지하고 실행 중인 서비스와 토큰 갱신의 종료를 확인하세요. 발송 시도 기록을 보존하고 당일 결과 미확인을 인계하세요. 같은 클라이언트의 호출 대기와 발급 상태를 확인하고 Mac 복귀 승인을 받은 뒤 Mac 한 곳에서만 조회를 재개하세요. 토큰 발급 결과나 두 호스트의 인계 상태를 확인할 수 없으면 양쪽 실조회를 보류하세요.
