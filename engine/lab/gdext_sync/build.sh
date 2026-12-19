#!/bin/sh
# Builds the KIE GDExtension sync lab into project/bin/ (git-ignored).
# Linux: libkie_gdext_sync.so, macOS (x86_64 or arm64, native arch): libkie_gdext_sync.dylib.
# Usage: ./build.sh            optimized build
#        SANITIZE=1 ./build.sh   -fsanitize=address,undefined build (same output name)
# CXX selects the compiler (default: c++).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cxx=${CXX:-c++}
out="$here/project/bin"
mkdir -p "$out"
case "$(uname -s)" in
  Darwin) lib="$out/libkie_gdext_sync.dylib"; shared="-dynamiclib" ;;
  *)      lib="$out/libkie_gdext_sync.so";    shared="-shared" ;;
esac
if [ "${SANITIZE:-0}" = "1" ]; then
  flags="-O1 -g -fno-omit-frame-pointer -fsanitize=address,undefined"
else
  flags="-O2"
fi
# shellcheck disable=SC2086
"$cxx" -std=c++17 $flags -fPIC -fvisibility=hidden -Wall -Wextra $shared \
  "$here/gdext_sync.cpp" -o "$lib"
echo "$lib"
