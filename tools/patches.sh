#!/usr/bin/env bash
# Manage the KIE patch queues in patches/<upstream>/.
#   tools/patches.sh apply   <upstream>   reset upstream/<name> to its pin, then git am every patch in series
#   tools/patches.sh refresh <upstream>   rewrite patches/<name>/*.patch from commits on top of the pin
#   tools/patches.sh status               show each upstream's pin and patch count
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
pin() { awk -v n="$1" '$1==n {print $3}' "$root/upstream/PINS"; }
die() { echo "error: $*" >&2; exit 1; }
cmd="${1:-status}"; name="${2:-}"
case "$cmd" in
  apply)
    [[ -n "$name" ]] || die "usage: $0 apply <upstream>"
    dir="$root/upstream/$name"; commit="$(pin "$name")"; [[ -n "$commit" ]] || die "no pin for $name"
    [[ -z "$(git -C "$dir" status --porcelain)" ]] || die "upstream/$name has uncommitted changes; refusing to reset"
    git -C "$dir" -c advice.detachedHead=false checkout -q "$commit"
    git -C "$dir" checkout -q -B kie-patches
    n=0
    while read -r p; do
      [[ -z "$p" || "$p" == \#* ]] && continue
      git -C "$dir" am -q --3way "$root/patches/$name/$p" || die "patch $p failed; resolve in upstream/$name or run git -C upstream/$name am --abort"
      n=$((n+1))
    done < "$root/patches/$name/series"
    echo "upstream/$name: pin $commit + $n patch(es) on branch kie-patches" ;;
  refresh)
    [[ -n "$name" ]] || die "usage: $0 refresh <upstream>"
    dir="$root/upstream/$name"; commit="$(pin "$name")"; out="$root/patches/$name"
    find "$out" -name '*.patch' -delete
    git -C "$dir" format-patch -q --zero-commit --no-signature -o "$out" "$commit..HEAD"
    { sed -n '/^#/p' "$out/series"; (cd "$out" && ls -1 *.patch 2>/dev/null || true); } > "$out/series.new" && mv "$out/series.new" "$out/series"
    echo "patches/$name: $(grep -vc '^#' "$out/series" || true) patch(es) written" ;;
  status)
    while read -r n tag commit; do
      [[ -z "$n" || "$n" == \#* ]] && continue
      echo "$n $tag $commit, $(grep -v '^#' "$root/patches/$n/series" | grep -c . || true) patch(es) queued"
    done < "$root/upstream/PINS" ;;
  *) die "unknown command $cmd" ;;
esac
