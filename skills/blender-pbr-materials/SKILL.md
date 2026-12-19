# PBR materials, textures and UVs for Godot

glTF carries the metallic-roughness PBR model. Blender's exporter understands a **Principled
BSDF** whose inputs are plain values or Image Texture nodes (through a Normal Map node for
normals, a Separate Color node for packed metallic/roughness). Anything else is dropped. Use
`blender_material_report` before blaming Godot.

## Read the report

- `status`: `supported`, `supported_with_warnings`, `partial` (something is lost), `unsupported`
  (not Principled: Glass, Toon, Mix Shader setups, procedural textures).
- `channels`: per glTF channel, `value`, `texture`, `normal_map`, `channel` (packed) or
  `unsupported_node` (the node the exporter cannot follow; bake it).
- `images`: size, power of two, color space, estimated VRAM (RGBA8 + mips, before compression).
- `transparency.gltf_alpha_mode`: OPAQUE, MASK (Alpha Clip) or BLEND. Godot maps BLEND to alpha
  blending (sorting cost); prefer MASK for foliage and fences.

## Rules that prevent most import bugs

1. Color space: base color and emission **sRGB**; metallic, roughness, normal, occlusion
   **Non-Color**. The report flags violations.
2. Normal maps go through a Normal Map node (tangent space). A texture wired straight into
   Normal is not exported as a normal map.
3. Ambient occlusion only exports through the `glTF Material Output` node group's Occlusion input.
4. Power-of-two textures (512, 1024, 2048). Budget profile `intel-mbp-2019-dev`: at most 1024 for
   props, 2048 for buildings/vehicles/heroes.
5. Procedural shaders (Noise, Voronoi, bump nodes, Mix of BSDFs) and multi-slot objects are
   **baked** with `blender_bake` (preview, textures only) or `"bake": {"resolution": 1024}` on the
   asset (`asset_add`), which exports the baked result. The source `.blend` is not changed.

## Baking

- Start at 512 or 1024; `intel-mbp-2019-dev` caps props at 1024. Each baked channel costs about
  resolution² × 5.3 bytes of VRAM before compression; the budget check counts it.
- Constant channels stay values. If the report says `baked: false, value: …` for a channel,
  nothing is wrong: no texture was needed.
- All material slots of an object become one material (one draw call). Do not bake objects that
  must keep separate, swappable materials.
- `uv: "smart"` makes a new layout (safe for overlapping or missing UVs). Use `uv: "existing"`
  only when the object's UVs are a non-overlapping 0–1 atlas.
- Read `problems`: low UV coverage (wasted texels), UVs outside 0–1, a normal map that does not
  look like one. A build with bake problems is `ok: false`.
- Not baked: transmission (glass), subsurface, clearcoat, sheen. `blender_material_report` lists
  them under `extended_features`; tell the person these will look different in Godot.
- Occlusion is opt-in (`channels` including `"occlusion"`); it needs more samples and time.

## UVs

`blender_geometry_analyze` reports UV layers, NaN UVs, zero-area UV faces and faces outside 0–1
(normal for tiling materials, wrong for atlases and lightmaps). Lightmapped static meshes in Godot
need a second UV set or Godot's own UV2 unwrap on import (Import dock: Meshes > Light Baking).
