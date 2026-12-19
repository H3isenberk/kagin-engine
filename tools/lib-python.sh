# Sourced by KIE scripts: sets `py` to a Python >= 3.10 (Godot 4.8's SCons needs it), or to "".
# KIE_PYTHON wins. Xcode's /usr/bin/python3 is 3.9 and is skipped by the version test.
# Looks in Homebrew (Intel and Apple Silicon) and the python.org installer's locations.
kie_find_python() {
  py="${KIE_PYTHON:-}"
  if [ -n "$py" ]; then return 0; fi
  for c in python3.13 python3.12 python3.11 python3.10 python3 \
           /usr/local/bin/python3.13 /usr/local/bin/python3.12 /usr/local/bin/python3.11 /usr/local/bin/python3.10 /usr/local/bin/python3 \
           /opt/homebrew/bin/python3 \
           /Library/Frameworks/Python.framework/Versions/3.13/bin/python3 /Library/Frameworks/Python.framework/Versions/3.12/bin/python3 \
           /Library/Frameworks/Python.framework/Versions/3.11/bin/python3 /Library/Frameworks/Python.framework/Versions/3.10/bin/python3; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then py="$c"; return 0; fi
  done
  py=""
}
