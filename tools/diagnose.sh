#!/bin/sh
# Writes build/out/logs/kie-diagnostic.txt: what is needed to understand a failed setup, build
# or launch, in a form that is safe to share. Needs only a POSIX shell (works before Node or
# Python are installed).
# Privacy: no environment variables are dumped (only whether a few named ones are set), the
# home folder path and user name are replaced, and token-like strings in logs are masked.
# Read the file before you share it.
root=$(cd "$(dirname "$0")/.." && pwd)
logs="${KIE_DIAG_LOGDIR:-$root/build/out/logs}"   # override is for the test suite
out="$logs/kie-diagnostic.txt"
mkdir -p "$logs"
user=$(id -un 2>/dev/null || echo user)
# sed -E with bracket classes: works with both BSD (macOS) and GNU sed, which differ on \| and the I flag.
redact() {
  sed -E -e "s#$HOME#~#g" -e "s#/(Users|home)/$user#~#g" \
      -e 's/([Tt][Oo][Kk][Ee][Nn]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Pp][Aa][Ss][Ss][Ww][Oo][Rr][Dd]|[Pp][Aa][Ss][Ss][Ww][Dd]|[Aa][Pp][Ii][_-]?[Kk][Ee][Yy]|[Bb][Ee][Aa][Rr][Ee][Rr]|[Cc][Oo][Oo][Kk][Ii][Ee])(%3D|[=: ]+)[^ &"]+/\1\2<redacted>/g' \
      -e 's/(sk|ghp|gho|ghs|xox[a-z])[-_][A-Za-z0-9_-]{16,}/<redacted-key>/g'
}
have() { command -v "$1" >/dev/null 2>&1; }
ver() { if have "$1"; then "$@" 2>&1 | head -2; else echo "not found"; fi; }
{
  echo "KIE diagnostic report"
  echo "generated: $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  echo
  echo "== system =="
  echo "os: $(uname -s) $(uname -r) $(uname -m)"
  have sw_vers && echo "macos: $(sw_vers -productVersion) ($(sw_vers -buildVersion))"
  if have sysctl; then
    echo "cpu: $(sysctl -n machdep.cpu.brand_string 2>/dev/null || echo '?')"
    echo "threads: $(sysctl -n hw.ncpu 2>/dev/null || echo '?')  ram_bytes: $(sysctl -n hw.memsize 2>/dev/null || echo '?')"
  fi
  [ -r /proc/meminfo ] && grep MemTotal /proc/meminfo
  have system_profiler && system_profiler SPDisplaysDataType 2>/dev/null | grep -E "Chipset Model|VRAM|Metal" | sed 's/^ *//'
  echo "disk: $(df -h "$root" 2>/dev/null | tail -1)"
  echo "shell: $(ps -p $$ -o comm= 2>/dev/null)  bash: $(bash --version 2>/dev/null | head -1)"
  echo
  echo "== tools =="
  echo "xcode-select: $(have xcode-select && xcode-select -p 2>&1 | head -1 || echo 'not found')"
  echo "clang++: $(ver clang++ --version | head -1)"
  echo "git: $(ver git --version)"
  echo "node: $(ver node --version)   npm: $(ver npm --version)"
  for p in python3 /usr/local/bin/python3 /opt/homebrew/bin/python3 /Library/Frameworks/Python.framework/Versions/Current/bin/python3; do
    have "$p" && echo "python: $p $("$p" --version 2>&1)  scons: $("$p" -c 'import SCons;print(SCons.__version__)' 2>/dev/null || echo no)  zstandard: $("$p" -c 'import zstandard;print("yes")' 2>/dev/null || echo no)"
  done
  echo "brew: $(have brew && brew --version 2>/dev/null | head -1 || echo 'not installed (not required)')"
  echo "set (values not shown): $(for v in KIE_PYTHON KIE_JOBS KIE_GODOT KIE_ROOT KIE_HOME KIE_T3_COMMAND VULKAN_SDK KIE_BLENDER; do eval "x=\${$v:-}"; [ -n "$x" ] && printf '%s ' "$v"; done)"
  echo
  echo "== repository =="
  echo "kie: $(git -C "$root" log -1 --format='%h %ad %s' --date=short 2>&1)"
  echo "uncommitted files: $(git -C "$root" status --short 2>/dev/null | grep -vc '^ m upstream' )"
  echo "pins:"; grep -v '^#' "$root/upstream/PINS" | sed 's/^/  /'
  for s in godot t3code; do echo "upstream/$s: $(git -C "$root/upstream/$s" rev-parse HEAD 2>/dev/null || echo 'not checked out')"; done
  echo "editor binaries: $(ls "$root/upstream/godot/bin" 2>/dev/null | tr '\n' ' ')"
  echo "app bundle: $([ -x "$root/build/out/KIE.app/Contents/MacOS/Godot" ] && echo present || echo absent)"
  echo "t3: $([ -x "$root/build/out/t3/node_modules/.bin/t3" ] && "$root/build/out/t3/node_modules/.bin/t3" --version 2>&1 | head -1 || echo 'not installed')"
  echo
  echo "== bootstrap check =="
  bash "$root/tools/bootstrap-macos.sh" --check 2>&1
  if have node; then
    echo
    echo "== kie doctor =="
    node "$root/tools/kie/bin/kie.mjs" doctor 2>&1 | head -80
  fi
  for f in build-editor.log validate.log; do
    if [ -f "$logs/$f" ]; then
      echo
      echo "== last 120 lines of $f =="
      tail -120 "$logs/$f"
      if [ "$f" = build-editor.log ]; then echo; echo "== error lines in $f (first 40) =="; grep -n -E "error:|Error |fatal|Killed|ld: |Undefined symbols|scons: \*\*\*" "$logs/$f" | head -40; fi
    fi
  done
  kh="${KIE_HOME:-$HOME/.kie}"
  if [ -d "$kh/logs" ]; then
    for f in "$kh"/logs/*.log; do [ -f "$f" ] && { echo; echo "== last 40 lines of $(basename "$f") =="; tail -40 "$f"; }; done
  fi
} 2>&1 | redact > "$out"
echo "Wrote $out ($(wc -l < "$out" | tr -d ' ') lines). Read it once before sharing; it should contain no secrets or personal paths."
