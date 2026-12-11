#!/usr/bin/env bash
set -euo pipefail

version=$1
log=$(mktemp)
trap 'rm -f -- "$log"' EXIT

for name in codegraph-linux-x64 codegraph; do
  for delay in 20 60 0; do
    state=$(node scripts/release-candidate.mjs npm-publication "$PWD" "$PWD/release" "$name")
    if [[ "$state" == published ]]; then
      break
    fi
    if npm publish "release/npm-tarballs/pennixrv-$name-$version.tgz" --access public --provenance --tag latest >"$log" 2>&1; then
      tail -n 8 "$log"
      deadline=$((SECONDS + 30 * 60))
      while true; do
        state=$(node scripts/release-candidate.mjs npm-publication "$PWD" "$PWD/release" "$name")
        if [[ "$state" == published ]]; then
          break
        fi
        if (( SECONDS >= deadline )); then
          printf 'npm accepted %s@%s, but its exact bytes are not visible; rerun this job to resume\n' "$name" "$version" >&2
          exit 1
        fi
        sleep 15
      done
      break
    fi

    tail -n 12 "$log" >&2
    if (( delay == 0 )) || ! grep -q 'TLOG_CREATE_ENTRY_ERROR' "$log" ||
        ! grep -Eq 'error creating tlog entry - \(50[0234]\)' "$log"; then
      exit 1
    fi
    sleep "$delay"
  done
done
