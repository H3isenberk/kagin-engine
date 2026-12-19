# Blender bridge

KIE works with Blender (4.5 LTS recommended) as a **separate application**. KIE never contains,
links or loads Blender code: it starts the person's installed Blender as its own process and
exchanges JSON files with a KIE-owned script (`tools/kie/src/blender/kie_blender.py`) that uses
Blender's public Python API. Blender's GPL therefore does not apply to KIE (same arrangement as
Godot's own `.blend` importer, which also runs Blender as an external program).

```
agent ──MCP──> kie mcp ── blender_* tools ──spawn──> blender --background --factory-startup
                 │                                    --disable-autoexec [file.blend]
                 │                                    --python kie_blender.py -- req.json res.json
                 └── blender_open ──spawn (detached)──> Blender with UI + save_post handler
                                                        (re-exports linked glTF on every save)
Godot (KIE editor) reimports the glTF on its next filesystem scan, or imports .blend files in the
project itself through Editor Settings > FileSystem > Import > Blender > Blender Path.
```

Building models from scratch: see [MODEL_STUDIO.md](MODEL_STUDIO.md).

## Tools

| MCP tool / CLI | Risk | What it does |
| --- | --- | --- |
| `blender_status` / `kie blender status [--selftest]`, `kie blender discover` | read | Blender found? version, LTS, Blender Path to paste into Godot, `.blend` files Godot will import. With `selftest`: starts Blender once and checks numpy, the glTF add-on and Cycles, and lists every candidate with the reason it was or was not used |
| `blender_scene_info` / `kie blender info [--summary]` | read | objects, transforms, modifiers, materials, verts/faces/tris (and tris after modifiers), images (missing?), actions, collections. `summary`: totals and the 8 heaviest meshes only |
| `blender_bake` / `kie blender bake` | write (cache only) | bake materials to PBR textures in `.kie/blender/bake-cache`; see Texture baking |
| `blender_asset_lint` / `kie blender lint` | read | unapplied or negative scale, no UVs, missing or absolute textures, ngons, unit scale, triangle budgets |
| `blender_export_gltf` / `kie blender export` | write | `.glb` or `.gltf`+`.bin`, Y-up, modifiers applied; target must be inside the workspace |
| `blender_link`, `blender_links`, `blender_sync` / `kie blender link|links|unlink|sync` | write | pair a `.blend` (anywhere) with a glTF in the project; re-export stale ones |
| `blender_open` / `kie blender open` | write | open in Blender's own window; every save re-exports the links of that file |
| `blender_run_script` / `kie blender run` | **execute** | arbitrary Python in a background Blender; **denied unless the person allowed it** |

Every background run uses factory settings (no user add-ons), `--disable-autoexec` (scripts
embedded in a `.blend` do not run), a timeout (180 s) with kill, and a fresh temp directory.
Each request also carries a deadline: Blender arms `SIGALRM` for timeout + 10 s, so a Blender
whose KIE parent was killed ends itself instead of running for ever (POSIX; not used for the UI
session). `blender_open` also passes `--disable-autoexec`; only the person can turn embedded
scripts on, with `kie blender open <file> --trust-scripts` (the MCP tool has no such argument).

## Asset engineering

| MCP tool / CLI | What it does |
| --- | --- |
| `blender_geometry_analyze` / `kie blender analyze` | non-manifold, boundary and wire edges; inconsistent winding; inverted normals (negative volume); degenerate faces; zero-length edges; duplicate and loose vertices; UV NaN, zero area, outside 0–1; scale; world bounds; triangle density; coplanar (dissolvable) edges; intersecting objects (BVH, bounded to 60 objects) |
| `blender_material_report` / `kie blender materials` | per material: glTF channels as values or textures, packed channels, normal-map wiring, AO (glTF Material Output group), transparency mode, color spaces, power-of-two, estimated VRAM; nodes the exporter cannot represent are reported, never silently dropped |
| `blender_lod_preview`, `blender_collision_preview` | generate in memory and report (tris, measured surface error, hull points); write nothing |
| `asset_add`, `asset_build`, `asset_status`, `asset_report`, `asset_history` / `kie asset …` | Asset Compiler over `.kie/assets.json` |
| `asset_budget_profiles` | Budget Guardian profiles |
| `gltf_validate` / `kie asset validate` | structural glTF validator (KIE's own, no dependencies) |
| `godot_import_status` / `kie asset imported` | has Godot imported the current bytes (MD5 vs Godot's import metadata) |
| `blender_procgen` / `kie blender procgen` | seeded procedural factory: modular_building, industrial_facility, road, fence, street_furniture, shipping_container, simple_vehicle, environment_prop |

**Asset Compiler.** One background Blender per asset runs: analysis, materials, optional generated
collision (`{"mode": "box"|"convex"|"mesh"}`) and LODs (`{"levels": [{"ratio"}|{"max_tris"}],
"distances": [m…]}`), atomic export (temp folder with `.gdignore`, replace only changed files),
then Node validates the glTF and checks the budget. The content key is the SHA-256 of the
.blend bytes, the asset settings, KIE's Blender scripts and the Blender version, so unchanged assets
are skipped in milliseconds and touched-but-identical files are not rebuilt. Each build appends to
`.kie/blender/exports.jsonl` (version history) and writes `.kie/blender/reports/<id>.json`.
`kie asset clean <id>` removes generated LOD files and the LOD scene (the main export only with
`--all`). The source `.blend` is never written.

**LODs in Godot.** Godot 4 already generates mesh LODs at import. KIE's explicit LODs are separate
files `<name>_lodN.glb` plus `<name>_lods.tscn`, which instances every level and overrides each
mesh's `visibility_range_begin/end` (verified loading in Godot 4.8). Use them when you need fixed
budgets or measured error.

**Collision.** Generated shapes are separate objects named `<object>-convcolonly` (box, convex) or
`<object>-colonly` (decimated trimesh), so Godot's importer creates StaticBody3D +
CollisionShape3D; they carry `kie_generated` in glTF extras to tell them from authored collision.

**Budgets.** `intel-mbp-2019-dev` (default) and `desktop-high`, categories prop, vehicle, building,
hero: drawn triangles, vertices, material slots, draw calls, texture size and estimated VRAM,
collision points, export size, LOD required above N triangles. The values are starting points, not
measurements on the target Mac. Override in `.kie/asset-budgets.json` (`{"profiles": {...}}`).

## Texture baking

Baking turns any Blender material (procedural textures, bump nodes, several material slots) into
the texture set glTF and Godot understand. It is **non-destructive**: Blender works on in-memory
copies of the object and its materials and the `.blend` is never saved (tests hash the source
before and after, with the file set read-only).

```
kie blender bake art/crate.blend --resolution 1024          # textures only, into the cache
kie asset add crate art/crate.blend res://assets/crate.glb --bake 1024   # baked export
```

In `.kie/assets.json`: `"bake": true` or `"bake": {"resolution": 1024, "samples": 4,
"channels": ["baseColor","metallic","roughness","normal","emissive","alpha"], "uv": "smart"}`.

| Setting | Values | Default |
| --- | --- | --- |
| `resolution` | 64, 128, 256, 512, 1024, 2048, 4096 | 1024 |
| `samples` | 1 to 256 (Cycles, CPU, fixed seed) | 4 (16 for occlusion) |
| `channels` | baseColor, metallic, roughness, normal, emissive, alpha, occlusion | all but occlusion |
| `uv` | `smart` (new non-overlapping `KIE_Bake` layout) or `existing` (the active UV map) | smart |

What happens per object:

1. A copy with modifiers applied gets its own UV map and copies of the materials.
2. Each channel is inspected on every material slot. A channel that is the same constant on all
   slots stays a **value** (no texture, no VRAM). Others are baked: base color, metallic,
   roughness, emission and alpha through an emission shader (so metallic surfaces keep their
   colour), normals as a tangent-space normal map, occlusion optionally.
3. All slots are merged into **one** Principled material: one draw call per object in Godot.
4. Every image is checked (NaN texels, an all-black base colour, a normal map whose mean is not
   near (0.5, 0.5, 1.0), UV coverage below 25 %, UVs outside 0–1) and hashed. Problems make the
   asset build `ok: false`.
5. In an asset build the baked copy is exported under the object's original name, with generated
   collision and LODs made from it; the budget check uses the baked textures' size and memory.

Incremental: the cache folder is `.kie/blender/bake-cache/<object>-<key>/`, where the key covers
the mesh, the UVs, every material node tree with its values and referenced image files, the bake
settings and the Blender version. An unchanged object reuses its PNGs (`cached: true`); a cache
file whose hash no longer matches `bake.json` is baked again. Re-baking the same input gives
bit-identical PNGs (checked in the tests on one machine; not claimed across machines or Blender
versions).

Godot: the `.glb` embeds the textures; Godot 4.8 imports them as albedo, metallic, roughness and
normal textures of a single surface. The end-to-end test reads the imported albedo texture back in
Godot and counts red and blue texels of a two-material cube.

Limits: Cycles on CPU only (deterministic, slow above 2048); transmission, subsurface, clearcoat
and sheen are not baked (the material report names them); no lightmaps; no multi-object atlas; one
UV layout per object; animated materials are baked at the current frame.

## Pipeline hardening

| Risk | What KIE does |
| --- | --- |
| Half-written file seen by Godot | Export goes to a temp folder (with `.gdignore`); each file is renamed into place only if its hash changed. For `.gltf` + `.bin` the `.bin` and textures move first and the `.gltf` last. A multi-file export is still not one atomic unit: prefer `.glb`. |
| Import feedback loops | Identical bytes are never rewritten, so Godot does not reimport; the LOD scene is also rewritten only when its text changes; the save handler never saves and ignores `.blend` targets. |
| Interrupted export (Blender killed) | The old target stays complete (test: Blender killed at 60 ms steps through an export; the target validates after every kill). Leftover `.kie-export-*` temp folders older than one hour are swept at the next build or `kie asset prune`. |
| KIE itself dies while Blender runs | Blender ends at its deadline (see Tools). |
| Two builds at once | `.kie/blender/build.lock` names the owning process; a second build fails with a clear message; a lock whose process is gone is taken over. |
| Stale resources | When an asset's settings stop producing a file (fewer LOD levels, no LOD scene), the old file and its `.import` are deleted, but only if the file is byte-identical to what KIE wrote; an edited file is kept and named in `warnings`. `kie asset prune` does the same for assets removed from the manifest. |
| Source edited during a build | The source hash is taken before and after; if it changed, the build is `ok: false` and is not recorded as current. |
| Invalid transformations | `blender_geometry_analyze` reports NaN/infinite matrices, zero scale, **shear** (a rotated child of a non-uniformly scaled parent, which glTF nodes cannot represent), objects beyond 10 km from the origin, an origin far from its geometry, scaled armatures. |
| Texture path portability | The material report flags absolute paths (POSIX, drive letter, UNC), backslashes, relative paths that leave the `.blend`'s folder, names that differ from the file on disk only by letter case, non-ASCII file names. |
| Cross-platform output names | Targets with characters Windows forbids, reserved device names (`con`, `nul`, `com1`…) or a trailing dot/space are refused; two assets whose outputs differ only by letter case are refused. |
| Material incompatibilities | Transmission, subsurface, clearcoat, sheen and anisotropy are named as outside core glTF PBR. |
| LOD scene node paths | Overrides are built from the exported file's node hierarchy with Godot's renaming (`Cube.001` becomes `Cube_001`); objects with a parent work. Nodes with duplicate sibling names are skipped and reported. |
| LOD error measured one way only | The surface error is now two-sided (source to LOD and LOD to source). |
| Unbounded settings | LOD levels (1–6), ratios, triangle targets, hull vertices (4–255), object lists (≤ 500), bake resolution and samples are range-checked before Blender starts; unknown bake keys are refused. |
| Huge `.blend` files | Hashing reads 1 MB pieces instead of loading the file. |
| Reproducibility | A forced rebuild of an unchanged source reports `changed: false` for every output (test). Procedural generation was already seed-deterministic. |
| Non-portable links | Link ids derive from the workspace-relative target; a link whose source is an absolute path is marked `portable: false`. |

## Script permission

`blender_run_script` is denied by default. Only the person can allow it, for one workspace:

- `kie blender allow-scripts --minutes 30` writes a time-limited grant to
  `~/.kie/grants/blender-scripts.json` (0600); `--minutes 0` revokes it; or
- start the MCP server with `KIE_BLENDER_SCRIPTS=allow`.

A project file can only turn it **off** (`.kie/policy.json`: `{"tools": {"blender_run_script":
"deny"}}`), because agents can write project files. Every call, allowed or denied, is appended to
`.kie/blender/audit.jsonl` with the script's SHA-256, and the exact script that ran is kept in
`.kie/blender/scripts/`. Honest limit: an agent that has a raw shell can run Blender itself; the
gate makes the typed tool safe and visible, it does not sandbox the shell.

## Files

| Where | What |
| --- | --- |
| `~/.kie/blender.json` | Blender executable chosen with `kie blender use <path>` |
| `~/.kie/grants/blender-scripts.json` | script grants (person only, 0600) |
| `<ws>/.kie/blender.json` | links (tracked: share them with the team) |
| `<ws>/.kie/blender/` | audit log, script copies, live-export status (add to `.gitignore`) |

Blender is looked up in this order: `KIE_BLENDER`, `~/.kie/blender.json`,
`/Applications/Blender.app`, `~/Applications/Blender.app`, `blender` on `PATH`.

## Two import routes

1. `.blend` in the project: Godot imports it itself once the Blender Path setting is set.
   Without the setting the import fails (verified: Godot 4.8 logs "Blender path is invalid or not
   set" and imports nothing else in that run).
2. Source `.blend` outside the project, or in a folder with `.gdignore`: link it to a `.glb`;
   only the `.glb` is committed and teammates need no Blender.

## Security validation (Blender)

| Threat | Control | Test |
| --- | --- | --- |
| Agent runs arbitrary Python in Blender | `blender_run_script` denied by default; person-only time-limited grant; project files cannot enable it; audit with SHA-256 | `blender.test.mjs` |
| Scripts embedded in a .blend run on open | background runs use `--disable-autoexec` and `--factory-startup` | argv asserted in tests |
| Writes outside the project (`../`, absolute paths) | every output resolved and confined to the workspace | unit tests |
| Symlinked folder inside the project leading outside | targets are checked again after following symlinks | unit test |
| Overwriting a source .blend by procgen | refused unless `overwrite` | unit test |
| Save/export loop, half-written files seen by Godot | save handler never saves; `.blend` targets dropped; temp folder + atomic rename | e2e test |
| Hung or crashing Blender | timeout and kill; error reported; other assets continue; previous output kept | fake-Blender tests |
| Malformed or hostile glTF (bad indices, escaping URIs, cycles) | validator reports, never throws | 11 planted cases + 300 fuzz cases |
| An opened .blend runs embedded scripts in the UI session | `blender_open` passes `--disable-autoexec`; `--trust-scripts` exists only on the person's CLI | argv and tool schema asserted |
| Code smuggled through bake/build settings | unknown keys refused; only enumerated values reach Blender | unit test |
| Grant forged inside the project | `.kie/policy.json` "allow", `.kie/grants/…`, another workspace's grant, an expired or malformed grant: all denied | unit test |
| Orphaned Blender after KIE is killed | deadline alarm inside Blender | e2e test (ends within seconds of a 2 s deadline) |
| Resource exhaustion through settings | ranges enforced before Blender starts | 28 rejected configurations in one test |
| Diagnostics leaking secrets | discovery and selftest output hold paths and versions only, no environment values | test plants a secret in the environment and searches the output |
| Environment injection into Blender's Python | `PYTHONPATH`, `PYTHONHOME`, `PYTHONSTARTUP`, `BLENDER_*_SCRIPTS` removed | code review |

Known limit: an agent with a raw shell can still start Blender itself. The gate protects the typed
tools and makes their use auditable; it is not a sandbox.

## macOS (Intel MacBook Pro 2019) first launch: Blender steps

1. Install **Blender 4.5 LTS for macOS Intel (x64)** from blender.org; drag it to /Applications
   (a versioned name such as `Blender 4.5.app` also works).
2. `kie blender status --selftest` → expect `found: true`, `version: 4.5.x`, `lts: true`,
   `recommended: true`, `selftest.ok: true` (numpy, glTF add-on, Cycles, baking).
   If not found, `discovery.candidates` says why for each place KIE looked: for example
   "built for arm64 only: this is the Apple Silicon download and cannot run on an Intel Mac"
   (KIE reads the app's Mach-O header, so this is known before the app is started), "not
   executable", or a quarantine hint. Otherwise: `kie blender use "/Applications/Blender.app/Contents/MacOS/Blender"`.
   The first run may be slow while macOS verifies the app (Gatekeeper); open Blender once by hand
   if macOS asks for confirmation.
3. `kie doctor` → the line `Blender (optional)` shows the path.
4. In `tests/fixtures/strategy_sim` (or any scratch project):
   `kie blender procgen shipping_container --seed 1 --blend-out art/container.blend`
   (create `art/.gdignore` first), then
   `kie asset add container art/container.blend res://assets/container.glb --collision convex --lods 0.5,0.2`
   and `kie asset build` → expect `ok: true`, 4 outputs, no budget failures.
5. Open the project in the KIE editor; `kie asset imported res://assets/container.glb` → `imported`.
   Open `res://assets/container_lods.tscn` and move the camera away: the LOD should switch at 20 m.
6. Live sync: `kie blender open art/container.blend --link res://assets/container.glb`; move an
   object in Blender, Ctrl+S, switch to the KIE editor: the asset updates. Save again without
   changes: `.kie/blender/live-status.json` shows `unchanged_skips` increasing.
7. Set Editor Settings > FileSystem > Import > Blender > Blender Path to the path from step 2 if
   you want Godot to import `.blend` files directly.
8. Quit Blender and the editor: `pgrep -fl Blender` should list nothing KIE started in the
   background (background runs exit after each operation).

Troubleshooting: "Blender not found" → step 2; exports time out on first use → Gatekeeper prompt
hidden behind other windows; Godot import error "Blender path is invalid" → a `.blend` is inside
the project without the Blender Path setting: set it, or move the file into a `.gdignore` folder.

## Testing

`tools/kie/test/blender.test.mjs`, `blender-assets.test.mjs` and `blender-hardening.test.mjs`
(baking, hardening, discovery, security boundaries). Unit tests use a fake Blender (`test/helpers/fake-blender.mjs`).
The end-to-end test needs a real Blender: `KIE_TEST_BLENDER=/path/to/blender tools/test.sh`, plus
`KIE_TEST_GODOT=<any Godot 4.8 editor binary>` to also check the Godot import (the KIE build is used
when present). `test/helpers/bpy-blender.py` lets
the `bpy` module from PyPI (`pip install "bpy==4.5.*"`, Python 3.11) stand in for the Blender
command line where no Blender app can be installed (that is how the Linux container verified it).

Two real Blenders are used in the container: the distribution's **Blender 4.0.2 binary**
(`/usr/bin/blender`, a real `blender` executable with its own process and exit behaviour) and
**Blender 4.5.18 LTS as the `bpy` module** behind the shim. On macOS (Intel) the Model Studio tests run with the official
Blender 4.5 LTS application.

Mutation testing (not part of `tools/test.sh`): `node tools/kie/test/helpers/mutation.mjs --seed 1
--count 160` applies one small change at a time (flipped comparison, dropped negation, dropped
`throw`, changed constant) to a copy of the bridge's Node code and runs the three Blender test
files against it. Survivors are listed with file and line. The harness has not completed a full
run yet.

An intermittent defect was found by running the suite repeatedly under load: the bake kept a
reference to a UV layer across an edit-mode operator, and Blender had reallocated the mesh's
attribute storage (seen as `KeyError: "sharp_face"` in roughly one run of four with 4.5). The
layer is now looked up by name after the operator. No deterministic regression test exists for
it; the evidence is repeated clean runs.
