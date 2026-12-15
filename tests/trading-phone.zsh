#!/bin/zsh -f
set -eu
cd "${0:A:h}/.."
if (( $# > 1 )) || [[ $# == 1 && $1 != reports ]]; then
  print -u2 '사용법: ./tests/trading-phone.zsh [reports]'
  exit 2
fi
read -r 'phone_ip?아이폰의 Tailscale IPv4 주소를 입력하세요. '
read -rs 'drill_password?이번 실습에서만 사용할 암호를 16~256자로 입력하세요. '
printf '\n'
node scripts/test-preflight.ts
node tests/trading-phone.mjs "$phone_ip" "$@" 3< <(printf '%s\n' "$drill_password")
