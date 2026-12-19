#!/usr/bin/env bash
# One command to validate a KIE checkout after building: environment doctor, then the test suite.
# Tests that need something this machine lacks (a KIE editor build, Blender) are skipped and
# counted as skipped, never as passed. Output is kept in build/out/logs/validate.log.
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
command -v node >/dev/null 2>&1 || { echo "Node.js is required (22.13 or newer). See tools/bootstrap-macos.sh --check"; exit 1; }
logdir="$root/build/out/logs"; mkdir -p "$logdir"
{
  echo "== kie doctor =="
  node "$root/tools/kie/bin/kie.mjs" doctor; doc=$?
  echo
  echo "== test suite =="
  (cd "$root/tools/kie" && node --test --test-concurrency=1 test/*.test.mjs) > "$logdir/tests.tap" 2>&1; tests=$?
  grep -E "^not ok|# SKIP" "$logdir/tests.tap" | sed 's/^/  /' | cut -c1-200
  grep -E "^# (tests|pass|fail|skipped)" "$logdir/tests.tap"
  echo
  if [[ $tests -eq 0 ]]; then echo "Tests: no failures (skipped tests were not run; see the SKIP lines)."; else echo "Tests: FAILURES. Full output: build/out/logs/tests.tap"; fi
  [[ $doc -eq 0 ]] || echo "Doctor reported problems (above)."
  exit $(( tests != 0 || doc != 0 ))
} 2>&1 | tee "$logdir/validate.log"
exit "${PIPESTATUS[0]}"
