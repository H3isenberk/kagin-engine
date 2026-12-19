# glTF interoperability between Blender and Godot

## Check the file, then the import

1. `gltf_validate` on the `.glb`/`.gltf`: structural errors (broken references, accessor bounds,
   indices past the vertex count, missing POSITION min/max, NaN positions, missing images or
   buffers) mean the exporter or a tool corrupted it: re-export, do not hand-edit.
   `stats.render_triangles` and `stats.render_primitives` (draw calls per instance) exclude
   collision-only meshes.
2. `godot_import_status`: `imported` means Godot's import metadata matches the file's current MD5;
   `pending` means Godot has not reimported the latest bytes (the KIE editor reimports when its
   window gets focus); `not imported` means it was never scanned.
3. `godot_errors` after the import for missing textures and import failures.

## Conventions

- Blender is Z-up, glTF and Godot are Y-up: export with +Y up (KIE always does). 1 unit = 1 m.
- Node names become Godot node names. Import hints by suffix: `-col` (mesh + trimesh body),
  `-convcol`, `-colonly`, `-convcolonly` (shape only), `-rigid`, `-navmesh`, `-noimp`; actions
  ending `-loop`/`-cycle` loop.
- Custom properties export as glTF `extras` (KIE marks generated LOD/collision with `kie_generated`).
- `.glb` is one binary file (best default). `.gltf` + `.bin` is text JSON (diffable, larger).
- Extensions: Godot 4 reads `KHR_materials_emissive_strength`, `KHR_texture_transform`,
  `KHR_materials_*` partially; `extensionsRequired` lists what a file cannot be read without.
  The validator warns about each.

## When Godot "does not update"

Atomic exports only replace files whose bytes changed, so an unchanged export does not trigger a
reimport (by design). If the source changed but `asset_status` says `up to date`, the content key
did not change: check the asset's `source` path. If `godot_import_status` stays `pending`, the
editor is not focused or not running.
