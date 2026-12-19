#!/usr/bin/env bash
# Setup check for KIE development on macOS (Intel x86_64 first, Apple Silicon later).
#   tools/bootstrap-macos.sh --check   verify the toolchain only; changes nothing, needs no network
#   tools/bootstrap-macos.sh           verify, then fetch the pinned Godot source and apply patch queues
# It never installs software; it prints what is missing and how to get it, with and without Homebrew.
# Verified on macOS 15 Intel. Apple Silicon: not tried.
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
check_only=0; [[ "${1:-}" == "--check" ]] && check_only=1
missing=0
ok()   { echo "  ok       $1"; }
miss() { echo "  MISSING  $1"; echo "           -> $2"; missing=1; }
info() { echo "  info     $1"; }

echo "KIE bootstrap: $(uname -s) $(uname -m), macOS $(sw_vers -productVersion 2>/dev/null || echo '?')"
[[ "$(uname -s)" == "Darwin" ]] || info "this is not macOS; the checks still run, the hints are for macOS"

if xcode-select -p >/dev/null 2>&1 && command -v clang++ >/dev/null 2>&1; then ok "Xcode command line tools ($(clang++ --version 2>/dev/null | head -1))"
else miss "Xcode command line tools (clang, git)" "xcode-select --install   (a dialog opens; about 2 GB)"; fi
if command -v git >/dev/null 2>&1; then ok "git ($(git --version | awk '{print $3}'))"; else miss "git" "comes with the Xcode command line tools"; fi

. "$root/tools/lib-python.sh"; kie_find_python
if [[ -n "$py" ]]; then
  ok "Python >= 3.10: $py ($("$py" -c 'import sys;print("%d.%d.%d"%sys.version_info[:3])'))"
  if "$py" -c 'import SCons, sys; v=tuple(map(int, SCons.__version__.split(".")[:2])); sys.exit(0 if v >= (4, 4) else 1)' 2>/dev/null; then ok "SCons >= 4.4 for that Python"
  else miss "SCons >= 4.4 for $py" "$py -m pip install --user 'scons>=4.4' zstandard   (if pip answers externally-managed-environment: use a venv, see docs/BUILD.md)"; fi
  if "$py" -c 'import zstandard' 2>/dev/null; then ok "Python zstandard"; else miss "Python zstandard" "$py -m pip install --user zstandard"; fi
else
  miss "Python 3.10 or newer (Xcode's python3 is 3.9, too old for Godot 4.8's build)" "installer from https://www.python.org/downloads/macos/  or, with Homebrew: brew install python@3.12"
  info "SCons and zstandard are checked once a Python is found"
fi

if command -v node >/dev/null 2>&1 && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null && command -v npm >/dev/null 2>&1; then ok "Node.js $(node --version) and npm"
else miss "Node.js 22.13 or newer with npm (found: $(node --version 2>/dev/null || echo none))" "LTS installer from https://nodejs.org  or, with Homebrew: brew install node"; fi

if [[ -n "${VULKAN_SDK:-}" ]] || ls "$HOME"/VulkanSDK/*/macOS/lib/libMoltenVK.dylib >/dev/null 2>&1 || ls "$HOME"/VulkanSDK/*/macOS/lib/MoltenVK.xcframework >/dev/null 2>&1; then
  ok "Vulkan SDK with MoltenVK (Forward+/Mobile renderers)"
else
  info "optional: no Vulkan SDK. The editor is built with vulkan=no and uses the Compatibility (OpenGL) renderer."
  info "          For Vulkan through MoltenVK later: https://vulkan.lunarg.com/sdk/home#mac"
fi
if ls -d /Applications/Blender*.app "$HOME"/Applications/Blender*.app >/dev/null 2>&1; then ok "Blender app found (optional; used by blender_* tools)"
else info "optional: no Blender app in /Applications (only the blender_* and asset tools need it; 4.5 LTS is the tested line)"; fi

mem_gb=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 17179869184) / 1073741824 ))
free_gb=$(df -g "$root" 2>/dev/null | awk 'NR==2 {print $4}')
info "$(sysctl -n hw.ncpu 2>/dev/null || echo ?) threads, ${mem_gb} GB RAM, ${free_gb:-?} GB free disk"
if [[ -n "${free_gb:-}" && "$free_gb" -lt 20 ]]; then miss "20 GB free disk (found ${free_gb} GB)" "free some space: the first build and its object cache take about 10-15 GB"; fi

if [[ -f "$root/upstream/godot/SConstruct" ]]; then ok "Godot source present (upstream/godot)"; else info "Godot source not fetched yet (the full bootstrap fetches it, about 300 MB)"; fi

if [[ $check_only -eq 1 ]]; then
  echo
  if [[ $missing -ne 0 ]]; then echo "Check finished: something is missing (see MISSING lines). Nothing was changed."; exit 1; fi
  echo "Check finished: the toolchain is complete. Next: tools/bootstrap-macos.sh"; exit 0
fi

echo
echo "Fetching the pinned Godot source (shallow)"
if ! git -C "$root" submodule update --init --depth 1 upstream/godot; then echo "Could not fetch upstream/godot (network?). Run this script again when online."; exit 1; fi
# T3 Code's source is optional: KIE runs the pinned release from npm (tools/build-t3.sh).
git -C "$root" submodule update --init --depth 1 upstream/t3code >/dev/null 2>&1 || info "optional T3 Code source not fetched (not needed to build or run KIE)"
"$root/tools/check-pins.sh" godot || exit 1
"$root/tools/patches.sh" apply godot || exit 1
echo
if [[ $missing -ne 0 ]]; then echo "Bootstrap finished, but tools are missing (see MISSING lines). Install them and run again."; exit 1; fi
echo "Bootstrap complete. Next, in this order:"
echo "  tools/build-editor.sh --app    # KIE editor; first build is long (8 to 16 minutes measured)"
echo "  tools/build-t3.sh && tools/install-skills.sh"
echo "  tools/validate.sh              # doctor + test suite"
echo "  tools/kie-editor.sh            # launch"
echo "If anything fails: tools/diagnose.sh writes a report you can share."
