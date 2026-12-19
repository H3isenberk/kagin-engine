# Geometry optimization, LODs and collision

Measure first, change second. All tools here read the `.blend` or write generated copies; none
of them modifies the source file. Changes to the source are the person's (or a script they allowed).

## Diagnose

1. `blender_geometry_analyze` on the file. Read `issues` by severity:
   - **error**: `non_manifold_edges` (more than two faces on an edge), `inconsistent_winding`
     (neighbours face opposite ways: shading seams, culling holes), `inverted_normals` (closed
     mesh with negative volume), `invalid_normals`, `uv_nan`, `negative_scale`. Fix before export.
   - **warning**: `duplicate_vertices` (Merge by Distance), `degenerate_faces`, `zero_length_edges`,
     `non_uniform_scale`/`unapplied_scale` (Apply Scale), `many_material_slots`, `no_uv`.
   - **info**: `boundary_edges` (open mesh: fine for props, wrong for trimesh collision),
     `dissolvable_edges` (Limited Dissolve candidates), `intersecting_objects`.
2. Compare `tris` with the budget (`asset_budget_profiles`, category prop/vehicle/building/hero).
   `tri_density_per_m2` shows meshes that are dense for their size.

## Reduce triangles

In order of quality: remove hidden faces and unseen backs; Limited Dissolve coplanar faces;
reduce Subdivision levels (compare `tris` and `tris_evaluated`); then decimate. Never decimate
the source as a first step: preview with `blender_lod_preview` and quote the measured
`surface_error.relative_max` (distance from the original surface, relative to the bounds diagonal;
under 0.005 is usually invisible at play distance, over 0.02 is visible up close).

## LODs

- Godot 4 already generates mesh LODs on import (Import dock: Meshes > Generate LODs). Explicit
  LODs from KIE are for control and measurement: fixed triangle counts, known error, separate
  files, a `<name>_lods.tscn` that switches them with `visibility_range_begin/end`.
- Configure in `.kie/assets.json`: `"lods": {"levels": [{"ratio": 0.5}, {"max_tris": 300}], "distances": [20, 45]}`
  then `asset_build`. Outputs `<name>_lod1.glb`… and `<name>_lods.tscn`; `kie asset clean <id>`
  removes them. If a level warns about its budget or error, report it rather than accepting it.

## Collision

- `blender_collision_preview` with `mode`: `box` (cheapest), `convex` (hull, reduced to
  `max_hull_verts`, default 64), `mesh` (decimated trimesh, static bodies only).
- Generated shapes are exported as `<object>-convcolonly` / `<object>-colonly` (Godot creates a
  StaticBody3D + CollisionShape3D) and carry `kie_generated` in the glTF extras. Say they are
  generated approximations; authored collision (objects the artist named `-col…`) always wins.
- Concave props (arches, U shapes) need several convex parts authored in Blender; one hull fills
  the gap. Report that instead of shipping a wrong hull.
