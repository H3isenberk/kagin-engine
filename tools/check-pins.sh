#!/usr/bin/env bash
# Verify submodules are checked out at the commits pinned in upstream/PINS.
# With names (e.g. `check-pins.sh godot`) only those are checked: the editor build needs
# Godot only; T3 Code comes from npm (tools/build-t3.sh), its source checkout is optional.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
status=0
while read -r name tag commit; do
  [[ -z "${name}" || "${name}" == \#* ]] && continue
  if [[ $# -gt 0 ]]; then case " $* " in *" $name "*) ;; *) continue ;; esac; fi
  dir="$root/upstream/$name"
  if [[ ! -e "$dir/.git" ]]; then echo "MISSING  $name (run: git submodule update --init --depth 1)"; status=1; continue; fi
  # With patches applied HEAD moves; the pinned commit must still be an ancestor of HEAD.
  head="$(git -C "$dir" rev-parse HEAD)"
  if [[ "$head" == "$commit" ]]; then echo "OK       $name $tag $commit"
  elif git -C "$dir" merge-base --is-ancestor "$commit" "$head" 2>/dev/null; then echo "PATCHED  $name $tag $commit + $(git -C "$dir" rev-list --count "$commit..$head") patch(es)"
  else echo "MISMATCH $name expected $commit ($tag), found $head"; status=1; fi
done < "$root/upstream/PINS"
exit $status
