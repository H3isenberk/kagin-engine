#!/usr/bin/env bash
# Build the KIE editor: pinned Godot + the kie module (engine/modules/kie).
# Linux x86_64 and macOS Intel: verified. Apple Silicon: not tried.
# Usage: tools/build-editor.sh [--app] [--mono] [--dev] [extra scons args]
#   --mono  C# support (module_mono): needs the .NET SDK 10; builds the editor, generates the C# glue,
#           builds the GodotSharp assemblies. Needed for projects with .cs scripts. Written, NOT yet run anywhere.
#   --app   macOS only: also assemble build/out/KIE.app from Godot's macOS editor bundle template
#   --install  macOS only: --app, then copy the bundle to /Applications/KIE.app (it keeps using this checkout's tools)
#   --dev   debug symbols and dev_build=yes (slower editor, better backtraces)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
godot="$root/upstream/godot"
app=0; mono=0; install=0; extra=()
for a in "$@"; do
  case "$a" in
    --app) app=1 ;;
    --install) app=1; install=1 ;;
    --mono) mono=1 ;;
    --dev) extra+=("dev_build=yes" "debug_symbols=yes") ;;
    *) extra+=("$a") ;;
  esac
done
[[ -f "$godot/SConstruct" ]] || { echo "upstream/godot is empty. Run tools/bootstrap-macos.sh (macOS) or: git submodule update --init --depth 1"; exit 1; }
"$root/tools/check-pins.sh" godot || { echo "Pins do not match (see above). Refusing to build an unpinned engine."; exit 1; }

case "$(uname -s)" in
  Darwin) platform=macos; threads="$(sysctl -n hw.ncpu)"; mem_gb=$(( $(sysctl -n hw.memsize) / 1073741824 )); arch="$(uname -m)"; [[ "$arch" == "arm64" ]] || arch=x86_64 ;;
  Linux)  platform=linuxbsd; threads="$(nproc)"; mem_gb=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1048576 )); arch="$(uname -m)" ;;
  *) echo "Unsupported host $(uname -s). Windows builds are planned (see docs/STATUS.md)."; exit 1 ;;
esac
# Single-compilation-unit builds peak near 1.5 GB per compile job; on a 16 GB Mac that is
# about 10 jobs, not the 16 hardware threads. KIE_JOBS overrides.
jobs="${KIE_JOBS:-$(( mem_gb * 2 / 3 < threads ? (mem_gb * 2 / 3 > 0 ? mem_gb * 2 / 3 : 1) : threads ))}"
# Python >= 3.10 runs SCons (Godot 4.8 requirement). Xcode's python3 is 3.9, so look further.
. "$root/tools/lib-python.sh"; kie_find_python
[[ -n "$py" ]] || { echo "No Python 3.10 or newer found. Install one (python.org installer, or: brew install python@3.12) or set KIE_PYTHON=/path/to/python3"; exit 1; }
"$py" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' || { echo "$py is older than 3.10. Set KIE_PYTHON to a Python 3.10 or newer."; exit 1; }
"$py" -c 'import SCons' 2>/dev/null || { echo "SCons is not installed for $py. Run: $py -m pip install --user 'scons>=4.4' zstandard   (if pip answers externally-managed-environment: use a venv, see docs/BUILD.md)"; exit 1; }
# Object cache: rebuilds after a branch switch or a clean reuse compiled objects.
cache="${KIE_SCONS_CACHE:-$root/build/scons-cache}"

args=(platform="$platform" arch="$arch" target=editor custom_modules="$root/engine/modules" scu_build=yes -j"$jobs" cache_path="$cache" cache_limit="${KIE_SCONS_CACHE_GB:-8}")
if [[ "$platform" == macos ]]; then
  # Intel Macs render through Vulkan via MoltenVK; without the Vulkan SDK the editor can
  # still be built, but only the OpenGL (Compatibility) renderer is available.
  if [[ -z "${VULKAN_SDK:-}" ]] && ! ls "$HOME"/VulkanSDK/*/macOS/lib/libMoltenVK.dylib >/dev/null 2>&1 && ! ls "$HOME"/VulkanSDK/*/macOS/lib/MoltenVK.xcframework >/dev/null 2>&1; then
    echo "Note: no Vulkan SDK found; building with vulkan=no (Compatibility renderer only)."
    args+=(vulkan=no)
  fi
fi
"$py" -c "import zstandard" 2>/dev/null || echo "Note: if the build stops on 'zstandard', run: $py -m pip install --user zstandard"

suffix=""
if [[ $mono -eq 1 ]]; then
  command -v dotnet >/dev/null 2>&1 || { echo "--mono needs the .NET SDK 10 (https://dotnet.microsoft.com/download, macOS x64 installer). 'dotnet' was not found."; exit 1; }
  dv="$(dotnet --version 2>/dev/null || echo 0)"
  [[ "${dv%%.*}" -ge 10 ]] || { echo "--mono needs .NET SDK 10 or newer (Godot 4.8's C# projects target net10.0); found $dv."; exit 1; }
  args+=(module_mono_enabled=yes); suffix=".mono"
fi
echo "Building with $py -m SCons, $jobs jobs ($threads threads, ${mem_gb} GB RAM): ${args[*]} ${extra[*]+${extra[*]}}"
start=$(date +%s)
# ${extra[@]+...}: bash 3.2, which macOS ships, fails on an empty array under `set -u`.
# The whole build output is kept for tools/diagnose.sh.
logdir="$root/build/out/logs"; mkdir -p "$logdir"
# Optional branding: put app_icon.png, splash.png and KIE.icns in branding/ to use your own (none is
# included, see branding/README.md). The run-time icon and the boot splash are compiled into the binary. They are copied over Godot's
# images for the build only and restored afterwards, so the pinned checkout stays clean.
if [[ -f "$root/branding/app_icon.png" ]]; then
  cp "$root/branding/app_icon.png" "$godot/main/app_icon.png"
  cp "$root/branding/splash.png" "$godot/main/splash.png"
  trap 'git -C "$godot" checkout -q -- main/app_icon.png main/splash.png' EXIT
fi
set +e
(cd "$godot" && "$py" -m SCons "${args[@]}" ${extra[@]+"${extra[@]}"}) 2>&1 | tee "$logdir/build-editor.log"
rc=${PIPESTATUS[0]}
set -e
if [[ $rc -ne 0 ]]; then
  echo
  echo "The build failed (exit $rc). Run tools/diagnose.sh and share build/out/logs/kie-diagnostic.txt."
  echo "If the failure is the compiler being killed or 'out of memory', retry with fewer jobs: KIE_JOBS=6 tools/build-editor.sh --app"
  exit $rc
fi
if [[ $mono -eq 1 ]]; then
  # C# glue and assemblies (modules/mono/README.md). The editor binary generates the glue itself.
  monobin="$godot/bin/godot.$platform.editor.$arch.mono"
  echo "Generating C# glue and building GodotSharp assemblies"
  { (cd "$godot" && "$monobin" --headless --generate-mono-glue modules/mono/glue) && (cd "$godot" && "$py" modules/mono/build_scripts/build_assemblies.py --godot-output-dir=./bin --godot-platform="$platform"); } 2>&1 | tee -a "$logdir/build-editor.log"
  [[ ${PIPESTATUS[0]} -eq 0 ]] || { echo "C# glue or assembly build failed. Run tools/diagnose.sh and share build/out/logs/kie-diagnostic.txt."; exit 1; }
fi
echo "Built in $(( $(date +%s) - start ))s:"
ls -1 "$godot/bin/" | grep -E "^godot\.$platform\.editor" || true

if [[ $app -eq 1 && "$platform" == macos ]]; then
  out="$root/build/out/KIE.app"
  rm -rf "$out"; mkdir -p "$root/build/out"
  cp -R "$godot/misc/dist/macos_tools.app" "$out"
  mkdir -p "$out/Contents/MacOS"
  cp "$godot/bin/godot.macos.editor.$arch$suffix" "$out/Contents/MacOS/Godot"
  chmod +x "$out/Contents/MacOS/Godot"
  # The editor looks for KIE's tools (kie CLI, T3 build, skills) in Contents/Resources/kie.
  # For a development bundle that is a link back to this checkout.
  mkdir -p "$out/Contents/Resources"
  # C# builds: the editor looks for its assemblies in Contents/Resources/GodotSharp.
  if [[ $mono -eq 1 ]]; then cp -R "$godot/bin/GodotSharp" "$out/Contents/Resources/GodotSharp"; fi
  ln -sfn "$root" "$out/Contents/Resources/kie"
  # The embedded Agent Studio (WKWebView) loads KIE's own agent server over plain http on loopback.
  for plist in "$out"/Contents/Info*.plist; do
    /usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity dict" -c "Add :NSAppTransportSecurity:NSAllowsLocalNetworking bool true" "$plist" >/dev/null 2>&1 || true
  done
  # Name, identifier and icon: KIE must not look like, or be grouped with, a stock Godot install.
  for plist in "$out"/Contents/Info*.plist; do
    /usr/libexec/PlistBuddy -c "Set :CFBundleName KIE" -c "Set :CFBundleIdentifier com.kagininteractive.kie" "$plist" >/dev/null 2>&1 || true
    /usr/libexec/PlistBuddy -c "Add :CFBundleDisplayName string KIE" "$plist" >/dev/null 2>&1 || /usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName KIE" "$plist" >/dev/null 2>&1 || true
    if [[ -f "$root/branding/KIE.icns" ]]; then
      /usr/libexec/PlistBuddy -c "Set :CFBundleIconFile KIE.icns" "$plist" >/dev/null 2>&1 || true
      /usr/libexec/PlistBuddy -c "Delete :CFBundleIconName" "$plist" >/dev/null 2>&1 || true
    fi
  done
  [[ -f "$root/branding/KIE.icns" ]] && cp "$root/branding/KIE.icns" "$out/Contents/Resources/KIE.icns"
  # Local, unsigned development bundle. Gatekeeper may ask on first open (right click > Open).
  echo "App bundle: $out (unsigned, for local development)"
  if [[ $install -eq 1 ]]; then
    rm -rf /Applications/KIE.app && ditto "$out" /Applications/KIE.app && echo "Installed: /Applications/KIE.app"
  fi
fi
