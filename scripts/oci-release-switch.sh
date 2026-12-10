#!/bin/bash

deploy_release() (
  set -euo pipefail
  umask 027

  if (( $# != 6 )); then
    printf '%s\n' 'Usage: oci-release-switch.sh BASE_SHA TARGET_SHA BUNDLE_REF BUNDLE SHA256' >&2
    exit 2
  fi
  root=${1%/} base=$2 target=$3 ref=$4 bundle=$5 checksum=$6
  [[ "$base" =~ ^[a-f0-9]{40}$ && "$target" =~ ^[a-f0-9]{40}$ && "$base" != "$target" &&
    "$ref" == refs/heads/* && "$bundle" == /* && -f "$bundle" && ! -L "$bundle" &&
    "$checksum" =~ ^[a-f0-9]{64}$ ]] || {
    printf '%s\n' 'Expected distinct full SHAs, a branch ref, an absolute bundle file and its SHA-256.' >&2
    exit 2
  }
  git check-ref-format "$ref"
  releases=$root/opt/stock-scout/releases
  old=$releases/$base
  new=$releases/$target

  services=(stock-scout-candidate-alert stock-scout-investment-report)
  pending=("" "")
  attempted=0

  lock=$root/run/lock/stock-scout-release.lock
  if [[ ! -e "$lock" ]]; then (set -o noclobber; : > "$lock"); fi
  [[ -f "$lock" && ! -L "$lock" && "$(stat -c '%u' "$lock")" == 0 ]]
  exec 9<"$lock"
  flock -n 9
  backup=$(mktemp -d "$root/var/backups/stock-scout-$target.XXXXXXXX")
  chmod 700 "$backup"
  stage=
  release_sha() {
    [[ "$(realpath -- "$1")" == "$1" ]] &&
      git -c safe.directory="$1" -C "$1" rev-parse HEAD
  }
  fail() {
    printf '%s\n' "$1" >&2
    return 1
  }
  read_timer() {
    systemctl show "$1.timer" --property=ActiveState,UnitFileState,NextElapseUSecRealtime
  }
  read_start() {
    local command
    command=$(systemctl show "$1.service" --property=ExecStart --value) || return 1
    [[ "$command" == *' ; ignore_errors='* ]] || return 1
    printf '%s\n' "${command%% ; ignore_errors=*}"
  }
  safe_to_switch() {
    local service=$1 state next property timer_state
    state=$(systemctl show "$service.service" --property=ActiveState --value)
    [[ "$state" == inactive || "$state" == failed ]]
    property=$(systemctl show "$service.timer" --property=NextElapseUSecRealtime --value)
    if [[ -z "$property" || "$property" == n/a ]]; then
      timer_state=$(systemctl show "$service.timer" --property=ActiveState --value)
      [[ "$timer_state" != active ]] || fail "Active timer without a next trigger for $service."
    else
      next=$(date -d "$property" +%s)
      (( next > $(date +%s) + 600 ))
    fi
  }
  verify_settings() {
    local root=$1 sha=$2 index service command expected
    [[ "$(release_sha "$root")" == "$sha" ]] || return 1
    for index in "${!services[@]}"; do
      service=${services[index]}
      [[ "$(systemctl show "$service.service" --property=WorkingDirectory --value)" == "$root" ]] || return 1
      [[ "$(systemctl show "$service.service" --property=NeedDaemonReload --value)" == no ]] || return 1
      command=$(read_start "$service") || return 1
      expected=${previous_exec[index]//"$old"/"$root"}
      [[ "$command" == "$expected" ]] || return 1
      [[ "$(read_timer "$service")" == "${previous_timers[index]}" ]] || return 1
    done
  }
  finish() {
    local status=$1 index service file restore restored=0
    trap - EXIT
    if ((status && attempted)); then
      printf '%s\n' 'Deployment verification failed. Restoring previous drop-ins.' >&2
      for index in "${!services[@]}"; do
        service=${services[index]}
        (( index < attempted )) || continue
        file=${configs[index]}
        if cmp -s -- "$file" "$backup/$service.conf"; then continue; fi
        if cmp -s -- "$file" "$backup/$service.new" &&
            restore=$(mktemp "$file.rollback.XXXXXXXX") &&
            cp -p -- "$backup/$service.conf" "$restore" &&
            mv -T -- "$restore" "$file"; then
          printf 'Restored %s\n' "$service"
        else
          restored=1
        fi
      done
      if ((restored)) || ! systemctl daemon-reload || ! verify_settings "$old" "$base"; then
        printf 'ROLLBACK_UNVERIFIED backup=%s\n' "$backup" >&2
      else
        printf 'ROLLBACK_VERIFIED sha=%s\n' "$base"
      fi
    fi
    for file in "${pending[@]}"; do
      if [[ -n "$file" ]]; then rm -f -- "$file"; fi
    done
    rm -f -- "$backup/release.bundle"
    if [[ -n "$stage" && -d "$stage" ]]; then
      rm -rf -- "$stage"
    fi
    exit "$status"
  }
  trap 'finish "$?"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  [[ "$(release_sha "$old")" == "$base" ]] || fail 'Installed release SHA does not match the base.'
  [[ ! -L "$new" ]] || fail 'Target release is a symbolic link.'
  for index in "${!services[@]}"; do
    service=${services[index]}
    safe_to_switch "$service"
    file=$root/etc/systemd/system/$service.service.d/90-stock-scout-release.conf
    [[ "$(systemctl show "$service.service" --property=WorkingDirectory --value)" == "$old" ]]
    [[ "$(systemctl show "$service.service" --property=NeedDaemonReload --value)" == no ]]
    [[ "$(systemctl show "$service.service" --property=DropInPaths --value)" == "$file" ]]
    [[ -f "$file" && "$(realpath -- "$file")" == "$file" ]]
    [[ "$(stat -c '%u:%g:%a' "$file")" == 0:0:644 ]]
    configs[index]=$file
    previous_exec[index]=$(read_start "$service")
    command=${previous_exec[index]}
    [[ "$command" =~ ^\{\ path=(/[^[:space:];]+)\ \; ]]
    node=${BASH_REMATCH[1]}
    script=${service#stock-scout-}.ts
    [[ "$command" == "{ path=$node ; argv[]=$node $old/scripts/$script --send" ]] ||
      fail "Effective ExecStart does not match the installed release for $service."
    previous_timers[index]=$(read_timer "$service")
    printf '%s\n' "${previous_timers[index]}" > "$backup/$service.timer"
    cp -p -- "$file" "$backup/$service.conf"
    [[ "$(grep -Fxc "WorkingDirectory=$old" "$file")" == 1 ]]
    [[ "$(grep -Fxc 'ExecStart=' "$file")" == 1 ]]
    [[ "$(grep -Fxc "ExecStart=$node $old/scripts/$script --send" "$file")" == 1 ]]
    [[ "$(grep -c '^ExecStart=' "$file")" == 2 ]]
    sed -e "s@^WorkingDirectory=$old\$@WorkingDirectory=$new@" \
        -e "/^ExecStart=/s@ $old/scripts/@ $new/scripts/@" "$file" > "$backup/$service.new"
    grep -Fxq "WorkingDirectory=$new" "$backup/$service.new"
    grep -Fq " $new/scripts/" "$backup/$service.new"
  done

  install -o root -g root -m 0600 -- "$bundle" "$backup/release.bundle"
  bundle=$backup/release.bundle
  printf '%s  %s\n' "$checksum" "$bundle" | sha256sum -c
  stage=$(mktemp -d "$releases/.stage-$target.XXXXXXXX")
  git -C "$stage" init -q
  git -C "$stage" fetch --no-tags --update-shallow "$old" "$base:refs/heads/verified-deploy-base"
  git -C "$stage" bundle verify "$bundle"
  git -C "$stage" fetch --no-tags "$bundle" "$ref"
  [[ "$(git -C "$stage" rev-parse FETCH_HEAD)" == "$target" ]] || fail 'Bundle ref does not match the target SHA.'
  git -C "$stage" checkout --detach "$target"
  git -C "$stage" branch -d verified-deploy-base
  changes=$(git -C "$stage" status --porcelain --ignored)
  [[ -z "$changes" ]]
  if [[ ! -e "$new" ]]; then
    chown -R root:stock-scout-alert "$stage"
    chmod -R g+rX,g-w,o-rwx "$stage"
    mv -T --no-clobber "$stage" "$new"
    [[ ! -e "$stage" ]]
  fi
  [[ "$(release_sha "$new")" == "$target" ]]
  [[ "$(stat -c '%u:%a' "$new")" == 0:750 ]]
  insecure=$(find "$new" \( ! -user root -o ! -group stock-scout-alert -o \( ! -type l -perm /022 \) \) -print -quit)
  [[ -z "$insecure" ]] || fail 'Target release ownership or mode is not read-only.'
  changes=$(git --no-optional-locks -c safe.directory="$new" -C "$new" status --porcelain --ignored)
  [[ -z "$changes" ]] || fail 'Target release contains local changes.'
  "$new/scripts/oci-synthetic-preflight.sh"

  for index in "${!services[@]}"; do
    service=${services[index]}
    safe_to_switch "$service"
    cmp -- "${configs[index]}" "$backup/$service.conf"
  done
  verify_settings "$old" "$base"
  for index in "${!services[@]}"; do
    file=${configs[index]}
    temporary=$(mktemp "$file.next.XXXXXXXX")
    pending[index]=$temporary
    install -o root -g root -m 0644 "$backup/${services[index]}.new" "$temporary"
  done

  printf 'BACKUP path=%s\n' "$backup"
  for index in "${!services[@]}"; do
    attempted=$((index + 1))
    mv -T -- "${pending[index]}" "${configs[index]}"
  done
  systemd-analyze verify "${services[0]}.service" "${services[1]}.service"
  systemctl daemon-reload
  verify_settings "$new" "$target"
  printf 'DEPLOYED sha=%s backup=%s\n' "$target" "$backup"
  finish 0
)

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin
  deploy_release / "$@"
fi
