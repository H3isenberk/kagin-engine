# Third-party licenses

| Component | Version | How KIE uses it | License | Full text |
| --- | --- | --- | --- | --- |
| Godot Engine | 4.8-stable (6b1d9928) | built from source as the KIE editor | MIT, Copyright (c) 2014-present Godot Engine contributors; (c) 2007-2014 Juan Linietsky, Ariel Manzur | `upstream/godot/LICENSE.txt`; bundled libraries in `upstream/godot/COPYRIGHT.txt` |
| T3 Code | v0.1.16 (64fe9a63) | official, unmodified CLI from npm (`t3@0.1.16`), which downloads T3's official runtime; source kept as a submodule | MIT, Copyright (c) 2026 T3 Tools Inc. | `upstream/t3code/LICENSE`; npm dependencies in `upstream/t3code/third-party-licenses/` |
| Blender | 4.5 LTS recommended (person's own install) | **not shipped and not linked**: KIE starts the installed Blender as a separate program and talks to it through files and Blender's Python API, like Godot's own `.blend` importer | GPL-2.0-or-later (Blender); KIE's `kie_blender.py`, `kie_assets.py`, `kie_procgen.py` are KIE code that only call the `bpy` API from inside the user's Blender process | blender.org/about/license |
| `bpy` (PyPI) | 4.5.x | **tests only**, never shipped: lets the Linux test machine run KIE's Blender scripts without a Blender app (`test/helpers/bpy-blender.py`) | GPL-2.0-or-later | pypi.org/project/bpy |
| Blender (Ubuntu package) with `python3-numpy` | 4.0.2 | **tests only**, never shipped: a real Blender executable in the Linux test container (`KIE_TEST_BLENDER=/usr/bin/blender`) | GPL-2.0-or-later (Blender), BSD-3-Clause (NumPy) | packages.ubuntu.com |

**Note on Blender.** KIE's Python files run inside Blender and import `bpy`.
Blender's position is that Python scripts using its API are covered by the GPL when distributed
together with Blender. KIE does not distribute Blender; these scripts are separate files executed by
the user's own Blender. They are offered under the MIT license like the rest of KIE, which is
compatible with the GPL, so they may also be used under its terms. Generated
assets (glTF files) are the user's data, not covered by Blender's license.

The `kie` Node tools have **no third-party dependencies** (Node.js built-ins only).
Agent CLIs (Claude Code, Codex, …) are installed and signed in by the user under their own terms;
KIE does not ship them.

Benchmark corpora (Godot demo projects, MIT; T3 Code, MIT) were cloned
only to measure retrieval. No code from them is in this repository; `docs/bench/*.json` holds only
task titles (commit subjects) and file paths.

KIE's own code (`engine/`, `tools/`, `skills/`, `docs/`, `tests/`) is under the MIT license
(`LICENSE`), except `engine/lab/gdext_sync/include/gdextension_interface.h`, which comes from Godot (MIT,
its notice is in the file). The upstream sources are submodules and stay under their own licenses.

Run `kie licenses` in a game project to audit its own third-party components.

## Trademarks

KIE is an unofficial project based on the Godot Engine and driving T3 Code. It is not affiliated
with, endorsed by or maintained by the Godot Foundation or T3 Tools Inc. "Godot" and "T3 Code" are
trademarks of their owners. KIE uses its own names ("KIE", "Agent Studio") and refers to Godot and
T3 Code only to say what it is built on (see `upstream/t3code/TRADEMARK.md`). KIE does not modify or
rebrand T3 Code; if a modified T3 Code is ever distributed, its branding must be replaced first.
