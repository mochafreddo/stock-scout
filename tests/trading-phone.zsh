#!/bin/zsh -f
set -eu
cd "${0:A:h}/.."
read -r 'phone_ip?아이폰의 Tailscale IPv4 주소를 입력하세요. '
read -rs 'drill_password?이번 실습에서만 사용할 암호를 16~256자로 입력하세요. '
printf '\n'
node scripts/test-preflight.ts
node tests/trading-phone.mjs "$phone_ip" 3< <(printf '%s\n' "$drill_password")
