#!/usr/bin/env bash
# Run the test suite against a private TMPDIR so the frequent `tmpdir()` scans
# stay cheap, and remove it afterwards. `--parallel` implies `--isolate`, which
# must stay (mock.module() pollution breaks a test without it). The timings file
# schedules the slowest files first.

set -uo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root" || exit 1

tmp_root="$(mktemp -d "${TMPDIR:-/tmp}/epimetheus-test-ci-XXXXXX")" || exit 1
trap 'rm -rf "$tmp_root"' EXIT INT TERM

export TMPDIR="$tmp_root"
mkdir -p .cache

status=0
bun test --parallel=8 --timings=.cache/test-timings.json --update-timings || status=$?
exit "$status"
