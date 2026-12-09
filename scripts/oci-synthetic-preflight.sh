#!/bin/bash
set -euo pipefail

release=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)

check_service() {
  local service=$1 test_file=$2 test_name=$3 user uid command node mount cache output status=0
  local -a options
  user=$(systemctl show --property=User --value "$service")
  command=$(systemctl show --property=ExecStart --value "$service")
  mount=$(systemctl show --property=BindReadOnlyPaths --value "$service")
  node=$(sed -n 's/^{ path=\([^ ;]*\) ;.*$/\1/p' <<< "$command")
  if [[ "$node" != /* || "${node##*/}" != node || -z "$user" ]]; then
    printf '%s: expected a Node executable and service user\n' "$service" >&2
    return 1
  fi
  uid=$(id -u "$user")
  if [[ "$uid" == 0 ]]; then
    printf '%s: expected a non-root service user\n' "$service" >&2
    return 1
  fi
  options=(--wait --pipe --collect
    "--property=User=$user" "--property=WorkingDirectory=$release"
    --property=UMask=0077 --property=PrivateNetwork=yes
    --property=PrivateTmp=yes --property=ProtectSystem=strict
    '--property=InaccessiblePaths=-/etc/stock-scout-alert -/var/lib/stock-scout-alert'
    --property=RuntimeMaxSec=120)
  if [[ -n "$mount" ]]; then
    cache="${node%/bin/node}/compat/ld.so.cache:/etc/ld.so.cache"
    if [[ "$mount" != "$cache:rbind" && "$mount" != "$cache" ]]; then
      printf '%s: unsupported loader mount\n' "$service" >&2
      return 1
    fi
    options+=("--property=BindReadOnlyPaths=$cache")
  fi

  printf '%s: checking child Node and synthetic report\n' "$service"
  systemd-run "${options[@]}" /usr/bin/env -i PATH=/usr/bin:/bin "$node" --input-type=commonjs -e \
    'process.exitCode = require("node:child_process").spawnSync(process.execPath, ["--version"], {env: {}, stdio: "inherit"}).status ?? 1'
  output=$(systemd-run "${options[@]}" /usr/bin/env -i PATH=/usr/bin:/bin "$node" --test \
    --test-reporter=tap "--test-name-pattern=$test_name" "$test_file") || status=$?
  printf '%s\n' "$output"
  if ((status)); then
    return "$status"
  fi
  if ! grep -Fxq "ok 1 - $test_name" <<< "$output"; then
    printf '%s: expected the named synthetic test to pass\n' "$service" >&2
    return 1
  fi
}

check_service stock-scout-candidate-alert.service tests/candidate-telegram.test.mjs \
  'private message distinguishes an empty evaluation from partial coverage and carries candidate evidence'
check_service stock-scout-investment-report.service tests/investment-report.test.mjs \
  'a mismatched query-time price age excludes the quote batch but keeps both listings'
