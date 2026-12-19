#!/usr/bin/env bash
# Launch the KIE editor. Arguments go to Godot, e.g.:
#   tools/kie-editor.sh                       project manager
#   tools/kie-editor.sh --path ~/games/mygame --editor
# Environment: KIE_HOME (default ~/.kie), KIE_AGENT_SERVER=0 to skip T3, KIE_BRIDGE=0 to skip the bridge.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
export KIE_ROOT="$root"
bin=""
if [[ -x "$root/build/out/KIE.app/Contents/MacOS/Godot" ]]; then bin="$root/build/out/KIE.app/Contents/MacOS/Godot"; fi
if [[ -z "$bin" ]]; then
  # A C# (.mono) build wins when both exist: it also opens projects without C#.
  bin="$(ls -1 "$root"/upstream/godot/bin/godot.*.editor.*.mono 2>/dev/null | head -1 || true)"
  [[ -n "$bin" ]] || bin="$(ls -1 "$root"/upstream/godot/bin/godot.*.editor.* 2>/dev/null | grep -v -e '\.app$' -e '\.mono$' | head -1 || true)"
fi
[[ -n "$bin" ]] || { echo "No KIE editor build found. Run tools/build-editor.sh first."; exit 1; }
[[ -x "$root/build/out/t3/node_modules/.bin/t3" ]] || echo "Note: T3 Code not installed for KIE (tools/build-t3.sh). Agent Studio will look for t3 on PATH."
exec "$bin" "$@"
