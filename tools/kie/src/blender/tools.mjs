// MCP tool definitions for the Blender bridge (blender_*). Blender runs as a separate process.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as assets from "./assets.mjs";
import * as blender from "./blender.mjs";
import { validateGltf } from "./gltf.mjs";
import { withImages } from "../mcp-server.mjs";
import * as model from "../model/model.mjs";
import { SHAPES } from "../model/recipe.mjs";

const S = { type: "string" };
const N = { type: "integer" };
const B = { type: "boolean" };
const strs = { type: "array", items: S };
const fmt = { type: "string", enum: ["GLB", "GLTF_SEPARATE"], description: "Default from the target extension" };

export function blenderToolDefs(root) {
  const tool = (name, description, properties, required, handler) => ({ name, description, inputSchema: { type: "object", properties, required, additionalProperties: false }, handler });
  return [
    tool("blender_status", "Is Blender installed (which version, LTS?), how Godot's native .blend import should be configured, number of links, and whether scripts are allowed. selftest also starts Blender once and checks what KIE needs (numpy, glTF exporter, Cycles for baking) and lists every place KIE looked for Blender with the reason a candidate was rejected.", { selftest: B }, [], (o) => blender.status(root(), o)),
    tool("blender_scene_info", "Read a .blend without opening the UI: objects (type, transform, modifiers, materials), per-mesh verts/faces/tris (also after modifiers), materials, images (missing?), actions, collections. Paths: res://, workspace-relative or absolute.",
      { blend: S, limit: { ...N, description: "Max objects listed, default 200" }, summary: { ...B, description: "Totals and the heaviest meshes only (much smaller answer)" } }, ["blend"], ({ blend, ...o }) => blender.info(root(), blend, o)),
    tool("blender_asset_lint", "Check a .blend for problems that break or bloat a Godot import: unapplied/negative scale, missing UVs or textures, absolute texture paths, ngons, unit scale, triangle budgets.",
      { blend: S, max_tris_object: N, max_tris_total: N }, ["blend"], ({ blend, ...o }) => blender.lint(root(), blend, o)),
    tool("blender_export_gltf", "Export a .blend to glTF (GLB or .gltf + .bin) inside the project, Y-up, modifiers applied by default. Godot reimports it on its next filesystem scan.",
      { blend: S, target: { ...S, description: "res:// or workspace path ending .glb or .gltf" }, format: fmt, objects: { ...strs, description: "Only these objects" }, apply_modifiers: B, animations: B }, ["blend", "target"],
      ({ blend, target, ...o }) => blender.exportGltf(root(), blend, target, o)),
    tool("blender_link", "Link a .blend (anywhere) to a glTF target in the project so blender_sync and Blender saves keep it exported. Stored in .kie/blender.json.",
      { blend: S, target: S, format: fmt, objects: strs, apply_modifiers: B, animations: B }, ["blend", "target"], ({ blend, target, ...o }) => blender.addLink(root(), blend, target, o)),
    tool("blender_links", "List linked .blend -> glTF pairs and which are stale (the .blend changed after the last export).", {}, [], () => blender.listLinks(root())),
    tool("blender_sync", "Re-export stale links (or all with force) so Godot reimports them.", { force: B, id: S }, [], (o) => blender.sync(root(), o)),
    tool("blender_open", "Open a .blend in Blender's own window (separate app). With link_to, or an existing link, every save in Blender re-exports the glTF for Godot.",
      { blend: S, link_to: { ...S, description: "res:// .glb/.gltf target to keep exported" }, format: fmt }, ["blend"], ({ blend, ...o }) => blender.openInBlender(root(), blend, o)),
    tool("blender_geometry_analyze", "Mesh analysis of a .blend (read-only): non-manifold/boundary/wire edges, degenerate faces, duplicate vertices, inconsistent winding, inverted normals, UV problems (NaN, zero area), scale, bounds, triangle density, dissolvable coplanar edges, intersecting objects.",
      { blend: S, objects: strs, intersections: B, max_material_slots: N, max_tri_density: { type: "number" } }, ["blend"], ({ blend, ...o }) => blender.runOp("analyze", o, { blend: blender.checkSource(root(), blend) })),
    tool("blender_material_report", "What glTF/Godot will get from each Blender material: PBR channels (base color, metallic, roughness, normal, occlusion, emission, alpha) as values or textures, transparency mode, texture color spaces and sizes, estimated texture memory, and node setups the exporter cannot represent (to bake).",
      { blend: S, materials: strs, include_unused: B }, ["blend"], ({ blend, ...o }) => blender.runOp("materials", o, { blend: blender.checkSource(root(), blend) })),
    tool("blender_bake", "Bake a .blend's materials to PBR textures (base color, metallic, roughness, normal, emissive, alpha; optional occlusion) with Cycles, into .kie/blender/bake-cache. The .blend is never saved. Constant channels stay values, not textures. Incremental: unchanged mesh + materials + settings reuse the cached PNGs. Reports per-channel pixel statistics and problems. To ship baked textures, add \"bake\" to the asset (asset_add) instead.",
      { blend: S, objects: strs, resolution: { ...N, enum: blender.BAKE_RESOLUTIONS }, samples: N, channels: { type: "array", items: { type: "string", enum: blender.BAKE_CHANNELS } }, uv: { type: "string", enum: ["smart", "existing"] }, force: B }, ["blend"], ({ blend, ...o }) => blender.bake(root(), blend, o)),
    tool("blender_lod_preview", "Preview LOD generation without writing anything: triangles per level and measured surface error (relative to the bounds diagonal). levels: [{ratio: 0.5} | {max_tris: 800}].",
      { blend: S, objects: strs, levels: { type: "array", items: { type: "object" } } }, ["blend", "levels"], ({ blend, ...o }) => blender.runOp("lod", o, { blend: blender.checkSource(root(), blend) })),
    tool("blender_collision_preview", "Preview generated collision (mode box | convex | mesh) without writing anything: points, triangles, the Godot shape type. Generated shapes are marked as generated, not authored.",
      { blend: S, objects: strs, mode: { type: "string", enum: ["box", "convex", "mesh"] }, max_hull_verts: N, target_tris: N }, ["blend"], ({ blend, ...o }) => blender.runOp("collision", o, { blend: blender.checkSource(root(), blend) })),
    tool("asset_status", "Assets in .kie/assets.json and whether each is up to date, stale (source, settings or KIE's Blender code changed) or never built.", {}, [], () => assets.assetStatus(root())),
    tool("asset_build", "Compile assets from .kie/assets.json: geometry and material analysis, optional generated collision and LODs, atomic glTF export (unchanged files are not rewritten), glTF validation, budget check. Incremental: skips assets whose content key is unchanged unless force.",
      { id: S, force: B }, [], (o) => assets.buildAll(root(), o)),
    tool("asset_add", "Add or replace an asset in .kie/assets.json. category: prop | vehicle | building | hero. collision: {mode}. lods: {levels: [{ratio}|{max_tris}], distances: [m...]}. bake: true | {resolution, samples, channels, uv} bakes materials to textures in the export.",
      { id: S, source: S, target: S, category: S, objects: strs, collision: { type: "object" }, lods: { type: "object" }, bake: { type: ["object", "boolean"] }, format: fmt }, ["id", "source", "target"], (a) => assets.addAsset(root(), a)),
    tool("asset_prune", "Remove build records and generated files of assets that are no longer in .kie/assets.json. A generated file that was edited since KIE wrote it is kept and reported.", {}, [], () => assets.pruneAssets(root())),
    tool("asset_report", "The last full build report of one asset (analysis, materials, budget rows, outputs with hashes).", { id: S }, ["id"], ({ id }) => {
      const r = assets.assetHistory(root(), id, 1);
      return r.length ? JSON.parse(readFileSync(join(root(), ".kie", "blender", "reports", `${id}.json`), "utf8")) : `No build of ${id} yet.`;
    }),
    tool("asset_history", "Export history of assets: time, source hash, output hashes and sizes.", { id: S, limit: N }, [], ({ id, limit }) => assets.assetHistory(root(), id, limit ?? 20)),
    tool("asset_budget_profiles", "Budget profiles and their limits (intel-mbp-2019-dev is the low-resource development profile).", {}, [], () => assets.BUDGET_PROFILES),
    tool("gltf_validate", "Validate a .glb/.gltf inside the workspace: structure, references, buffer/accessor bounds, index ranges, POSITION min/max and NaN, missing images; plus triangle/vertex/draw-call stats.",
      { path: S }, ["path"], ({ path }) => validateGltf(blender.checkTarget(root(), path).abs)),
    tool("godot_import_status", "Has Godot imported the current bytes of a file? Compares the file's MD5 with Godot's import metadata: imported | pending | not imported | missing.", { path: S }, ["path"], ({ path }) => assets.importStatus(root(), path)),
    tool("model_check", `Model Studio: build a 3D model from a recipe (data, no Python) in memory, measure it and LOOK at it. Returns every problem with its fix (parts that float, hang above or reach below the ground, flicker, wrong size, too many triangles) and a picture: four views with a 1.75 m person, plus the problem parts in red. Writes nothing to the project. Load the skill blender-model-studio for the recipe format. Shapes: ${Object.keys(SHAPES).join(", ")}. Work in this order: few big parts, check, then details.`,
      { file: { ...S, description: "Recipe in the workspace, e.g. art/tower.model.json" }, recipe: { type: "object", description: "Or the recipe itself" }, params: { type: "object", description: "Override the recipe's params" } }, [],
      async (o) => { const r = await model.checkModel(root(), o); return withImages({ ...r, part_table: r.errors || r.parts <= 40 ? r.part_table : undefined }, [join(root(), r.look.image)]); }),
    tool("model_build", "Model Studio: check a recipe like model_check and export it as .glb for Godot (and/or save an editable .blend). Refuses to write while the model has errors.",
      { file: S, recipe: { type: "object" }, params: { type: "object" }, target: { ...S, description: "res://….glb" }, save_blend: { ...S, description: "A new .blend; an existing file is never replaced" }, allow_problems: B }, [],
      async (o) => { const r = await model.buildModel(root(), o); return withImages({ ...r, part_table: undefined }, [join(root(), r.look.image)]); }),
    tool("blender_look", "LOOK at an existing .blend, .glb or .gltf: one picture with four views (front right, back left, front, above) and a 1.75 m person for scale. Read-only. Use it after every change to a model, and on reference assets before matching their style.",
      { path: S, objects: strs }, ["path"], async ({ path, objects }) => { const r = await model.look(root(), path, { objects }); return withImages(r, [join(root(), r.look.image)]); }),
    tool("blender_procgen", `Generate a seeded, reproducible asset with KIE's procedural factory (${blender.GENERATORS.join(", ")}) and export it (target) and/or save a .blend (save_blend). Same generator + params + seed = same file.`,
      { generator: { type: "string", enum: blender.GENERATORS }, seed: N, params: { type: "object" }, target: S, save_blend: S, name: S }, ["generator"], (o) => blender.procgen(root(), o)),
    tool("blender_run_script", "EXECUTE tool: run Python in a background Blender (optionally on a .blend; set `result` to return JSON). Denied unless the person granted it (kie blender allow-scripts). Every call is audited. Prefer the typed blender_* tools.",
      { code: S, blend: S, save: { ...B, description: "Save the .blend after the script" }, script_args: { type: "object" } }, ["code"], (a) => blender.runScript(root(), a)),
  ];
}
