# Blender asset pipeline with KIE

Blender is a separate application. KIE starts the person's installed Blender (4.5 LTS
recommended) as its own process and talks to it through the `blender_*` tools. Never paste
Blender source or add-ons into the game project, and never start Blender by hand from a shell
when a typed tool exists.

## Two ways an asset reaches Godot

1. **`.blend` inside the project.** Godot 4 imports it itself, running Blender in the background.
   This needs Editor Settings > FileSystem > Import > Blender > Blender Path set to the Blender
   executable (`blender_status` prints the path to use). Without it the import fails with
   "Blender path is invalid or not set". Good for small teams where everyone has Blender.
2. **Linked source art** (a `.blend` outside the project, or in a folder with a `.gdignore`):
   `blender_link` pairs it with a `.glb` in the project, and `blender_sync` or a save in Blender
   (opened with `blender_open`) re-exports it. Only the `.glb` is committed; collaborators do not
   need Blender. Prefer this for heavy source files.

`blender_status` lists `.blend` files Godot will try to import (`blend_files_godot_imports`);
if the Blender Path is not set, fix that or move them before anything else.

## Procedure

1. `blender_status`. If Blender is missing, tell the person; do not install software yourself.
2. Read before changing: `blender_scene_info` gives objects, transforms, modifiers, materials,
   triangles before and after modifiers (`tris_evaluated` is what an export contains).
3. `blender_asset_lint` with budgets when the person or the project knowledge gives them
   (`kie_knowledge_search "poly budget"`). Report errors first: missing textures, negative
   scale, over-budget meshes.
4. Export: `blender_export_gltf` to a `res://` `.glb` (one file, best default) or `.gltf` (text +
   `.bin`, easier diffs). Pass `objects` to export a subset. Modifiers are applied by default.
5. For assets the person keeps editing: `blender_link`, then `blender_open` with the same file.
   Each Ctrl+S in Blender re-exports. Godot reimports when the KIE editor window gets focus.
6. Verify in Godot: `godot_resource_info` on the `.glb`, then `godot_errors`. If the editor is not
   running, say the import is unverified.

## Asset Compiler (repeatable builds)

For assets that ship, prefer the manifest over one-off exports:

1. `asset_add` with `id`, `source` (.blend), `target` (res:// .glb), `category`
   (prop | vehicle | building | hero), optional `collision` (`{"mode": "convex"}`) and `lods`.
   It is stored in `.kie/assets.json` (commit it).
2. `asset_build` runs one background Blender per asset: geometry and material analysis,
   generated collision and LODs, atomic export, glTF validation and the budget check.
   It is incremental: an asset is rebuilt only when the .blend, its settings, KIE's Blender code or
   the Blender version changed (`asset_status` says why). `force` rebuilds anyway.
3. Read `budget_failures`, `geometry_errors`, `material_problems`. `ok: false` means the asset
   does not meet the profile; the files are still written so the person can look at them.
4. `godot_import_status` tells whether Godot has imported the new bytes yet.

Budget profiles (`asset_budget_profiles`): `intel-mbp-2019-dev` (default, a 2019 Intel
MacBook Pro and older PCs) and `desktop-high`. Their numbers are starting points, not
measurements; override them in `.kie/asset-budgets.json`.

## Live editing safety

Exports go to a temporary folder (with `.gdignore`) and replace the target only if the bytes
changed, so Godot never reads half-written files and identical exports cause no reimport. Saves in
a Blender opened by `blender_open` are debounced (a burst of saves gives one export), the save
handler never saves (no save/export loop), and only the opened file triggers exports.

## Fixing problems

The typed tools only read and export; they never change the `.blend`. Fixes (apply scale,
add UVs, decimate, relink textures) are done by the person in Blender, or by
`blender_run_script` **only if the person has allowed scripts** (`kie blender allow-scripts`).
A denial is an answer: report what should change and stop. Do not work around it by running
Blender from a shell. When scripts are allowed, prefer writing to a copy (`save_as_mainfile`)
over `save: true`, and say exactly what the script changed.

## Pitfalls

- 1 Blender unit = 1 metre in Godot. A unit scale other than 1.0 is flagged by the lint.
- Unapplied scale makes collision shapes wrong; negative scale flips normals.
- Subdivision modifiers multiply triangles on export: compare `tris` and `tris_evaluated`.
- Absolute texture paths break on another machine; make them relative or pack the images.
- Godot import hints in object names (`-col`, `-rigid`, `-noimp`, …): see
  `reference/godot-import.md`.
