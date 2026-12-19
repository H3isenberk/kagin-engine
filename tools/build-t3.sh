#!/usr/bin/env bash
# Install the pinned, unmodified T3 Code CLI into build/out/t3 for KIE's Agent Studio.
# KIE runs it as `t3 serve` on 127.0.0.1 with its own data folder (~/.kie/t3); it never
# uses or changes an existing ~/.t3. Verified on Linux with t3 0.1.16 from npm.
# The npm package downloads T3's official runtime for this platform on first run, into
# $T3CODE_HOME/runtime (KIE sets T3CODE_HOME=~/.kie/t3).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
version="$(awk '$1=="t3code"{print $2}' "$root/upstream/PINS" | sed 's/^v//')"
out="$root/build/out/t3"
mkdir -p "$out"
# Source build: the npm launcher has no runtime for some hosts (macOS Intel: "no T3 Code CLI build is
# available for darwin-x64"). There, or with --source, build the pinned server and web client from
# upstream/t3code and write a launcher to build/out/t3/bin/t3, which the editor prefers.
# Verified on macOS 15 Intel with Node 26.15 (2026-12-18). Needs network for npm packages.
source_build=0
[[ "${1:-}" == "--source" ]] && source_build=1
[[ "$(uname -s)-$(uname -m)" == "Darwin-x86_64" ]] && source_build=1
if [[ $source_build -eq 1 ]]; then
  command -v node >/dev/null && command -v npm >/dev/null || { echo "Node.js (26.x) and npm are required."; exit 1; }
  src="$root/upstream/t3code"
  [[ -f "$src/package.json" ]] || git -C "$src" checkout -q -- . 2>/dev/null || git -C "$root" submodule update --init --depth 1 upstream/t3code
  [[ -f "$src/package.json" ]] || { echo "upstream/t3code has no sources. Run: git submodule update --init --depth 1 upstream/t3code"; exit 1; }
  "$root/tools/check-pins.sh" t3code || { echo "upstream/t3code is not at its pin. Refusing to build."; exit 1; }
  # The pinned package manager, kept inside the KIE tree (nothing is installed system-wide).
  pm="$(node -p "require('$src/package.json').packageManager")"
  tools="$root/build/out/tools"; mkdir -p "$tools"
  [[ "$("$tools/node_modules/.bin/pnpm" --version 2>/dev/null)" == "${pm#pnpm@}" ]] || npm install --prefix "$tools" --no-audit --no-fund "$pm"
  export PATH="$tools/node_modules/.bin:$PATH"
  # Only the server, the web client and the build scripts: no desktop, mobile or marketing packages.
  (cd "$src" && pnpm install --frozen-lockfile --filter "t3..." --filter "@t3tools/web..." --filter "@t3tools/scripts..." --filter .)
  (cd "$src/apps/web" && pnpm run build)
  (cd "$src/apps/server" && node scripts/cli.ts build)
  mkdir -p "$out/bin"
  printf '#!/bin/sh\n# Written by tools/build-t3.sh: T3 Code %s built from upstream/t3code.\nexec node "%s" "$@"\n' "$version" "$src/apps/server/dist/bin.mjs" > "$out/bin/t3"
  chmod +x "$out/bin/t3"
  have="$("$out/bin/t3" --version 2>/dev/null | awk '{print $2}')"
  [[ "$have" == "v$version" ]] || { echo "Built t3 reports '$have', expected v$version"; exit 1; }
  echo "T3 Code $have built from source; launcher at $out/bin/t3"
  exit 0
fi
command -v npm >/dev/null || { echo "npm (Node.js 22.13 or newer) is required."; exit 1; }
[[ -f "$out/package.json" ]] || echo '{ "name": "kie-t3", "private": true }' > "$out/package.json"
npm install --prefix "$out" --no-audit --no-fund --save-exact "t3@$version"
have="$("$out/node_modules/.bin/t3" --version 2>/dev/null | awk '{print $2}')"
[[ "$have" == "v$version" ]] || { echo "Installed t3 reports '$have', expected v$version"; exit 1; }
echo "T3 Code $have installed at $out/node_modules/.bin/t3"
