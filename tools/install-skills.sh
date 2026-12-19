#!/bin/sh
# Install the bundled KIE skills into ~/.kie/skills (or $KIE_HOME/skills).
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
KIE="node $ROOT/tools/kie/bin/kie.mjs"
# Skills that others depend on come first, then every other folder with a manifest.
first="deterministic-simulation-testing gdscript-engineering"
rest=$(for d in "$ROOT"/skills/*/; do n=$(basename "$d"); case " $first " in *" $n "*) ;; *) [ -f "$d/kieskill.json" ] && echo "$n" ;; esac; done)
for s in $first $rest; do
  $KIE skill test "$ROOT/skills/$s" > /dev/null || { echo "skill $s failed its tests"; exit 1; }
  $KIE skill install "$ROOT/skills/$s" --force > /dev/null && echo "installed $s"
done
