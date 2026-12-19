# Test helper: makes the `bpy` Python module (pip install bpy==4.5.*) behave like the subset of the
# Blender command line KIE uses, so the bridge's Blender-side code runs for real without a Blender
# app. Usage: python bpy-blender.py [--background] [--factory-startup] [--disable-autoexec]
#             [file.blend] [--python-exit-code N] [--python script.py] [-- args...]
import runpy
import sys

import bpy

args = sys.argv[1:]
if "--version" in args:
    print(f"Blender {bpy.app.version_string} (bpy module shim)")
    sys.exit(0)
before = args[: args.index("--")] if "--" in args else args
scripts = []
blend = None
i = 0
while i < len(before):
    a = before[i]
    if a in ("--python", "-P"):
        scripts.append(before[i + 1])
        i += 2
        continue
    if a == "--python-expr":  # used by Godot's own .blend importer
        scripts.append(("expr", before[i + 1]))
        i += 2
        continue
    if a in ("--python-exit-code",):
        i += 2
        continue
    if not a.startswith("-") and a.endswith(".blend"):
        blend = a
    i += 1
if blend:
    bpy.ops.wm.open_mainfile(filepath=blend)
sys.argv = ["blender"] + args
for script in scripts:  # like Blender, several --python scripts run in order
    if isinstance(script, tuple):
        exec(compile(script[1], "<python-expr>", "exec"), {"__name__": "__main__"})
    else:
        runpy.run_path(script, run_name="__main__")
# Blender --background exits after its scripts; the bpy module can hang at interpreter exit once
# app handlers are registered, so leave the same way Blender does.
sys.stdout.flush()
sys.stderr.flush()
import os  # noqa: E402

os._exit(0)
