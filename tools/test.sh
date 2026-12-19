#!/usr/bin/env bash
# Run KIE's test suite. Engine tests use the KIE editor build if present and are skipped otherwise.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/tools/kie" && node --test --test-concurrency=1 test/*.test.mjs
