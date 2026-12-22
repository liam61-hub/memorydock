#!/usr/bin/env bash
set -euo pipefail

apply=false
if [[ ${1:-} == --apply ]]; then
  apply=true
  shift
fi
if [[ $# != 1 || $1 == -* ]]; then
  printf '%s\n' 'Usage: bash deploy/cloud/backup.sh [--apply] <backup-directory>' >&2
  exit 2
fi

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
env_file=${MEMORYDOCK_CLOUD_ENV_FILE:-$repo/.env.cloud}
compose=(docker compose --project-directory "$repo" --env-file "$env_file" -f "$repo/docker-compose.cloud.yml")

if [[ $apply == false ]]; then
  printf 'Dry run. Pause the MemoryDock service if running, archive Markdown, LanceDB and a SQLite backup to %s, then restart it.\n' "$1"
  exit 0
fi

umask 077
mkdir -p -- "$1"
destination=$(cd -- "$1" && pwd)
staged=$(mktemp "$destination/.memorydock-cloud.XXXXXXXX")
archive="$destination/memorydock-cloud-$(date -u +%Y%m%dT%H%M%SZ)-${staged##*.}.tar.gz"
restart=false

cleanup() {
  status=$?
  if [[ $restart == true ]]; then
    "${compose[@]}" start memorydock >&2 || status=1
  fi
  rm -f -- "$staged"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

running=$("${compose[@]}" ps --status running -q memorydock)
if [[ -n $running ]]; then
  restart=true
  "${compose[@]}" stop memorydock >&2
fi

"${compose[@]}" run --rm --no-deps -T memorydock node dist/cloud/backup.js > "$staged"
tar -tzf "$staged" > /dev/null
mv -- "$staged" "$archive"
printf 'Backup written to %s\n' "$archive"
