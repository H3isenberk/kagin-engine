# Procedural asset factory

`blender_procgen` builds assets from KIE's own seeded generators in a background Blender. The
same generator, parameters and seed always give the same geometry and the same exported bytes,
so a seed is a complete description of an asset: store seeds, not files, in design notes.

## Generators and main parameters (metres)

| generator | params |
| --- | --- |
| `modular_building` | floors, bays_x, bays_y, bay_width, floor_height, wall (brick/concrete) |
| `industrial_facility` | tanks, tank_radius, tank_height |
| `road` | length, lanes, lane_width, curb_width |
| `fence` | length, post_spacing, height, material (wood/steel) |
| `street_furniture` | kind (lamp/bench/bollard), height, length |
| `shipping_container` | length (6.058 or 12.192), height, color |
| `simple_vehicle` | kind (car/truck), color |
| `environment_prop` | kind (crate/barrel/pallet/rock), size |

Missing parameters are chosen from the seed; `resolved_params` in the result says what was used.

## Procedure

1. Generate to a `.blend` inside the workspace, in a folder with a `.gdignore` (for example
   `art/generated/`), so Godot does not import the source: `save_blend: "art/generated/bldg_12.blend"`.
2. Register it with `asset_add` (category building/vehicle/prop, collision `box` for buildings,
   `convex` for props, LODs for anything above the budget's `lod_required_above_tris`) and run
   `asset_build`. Check the budget rows.
3. For quick blockouts, `target: "res://blockout/x.glb"` exports directly.

## Output conventions

One mesh object per asset, one material slot per material (one draw call each), origin at ground
centre, transforms applied, planar UVs at 1 unit per metre for tiling textures, flat PBR
materials named `KIE_<material>` to be replaced by the art team's materials. Generated geometry is
KIE's own work: no third-party models or textures are used.

These are blockout-to-mid quality assets. Do not claim they are final art; say what a modeller
should replace (window detail, bevels, trims, decals).
