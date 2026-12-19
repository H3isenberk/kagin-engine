// Asset engineering on top of the Blender bridge: glTF validation (with seeded fuzzing), budgets,
// manifest checks, path and symlink confinement, import status, failure recovery, and end-to-end
// runs with a real Blender 4.5 (KIE_TEST_BLENDER) and Godot (KIE_TEST_GODOT or the KIE build).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as assets from "../src/blender/assets.mjs";
import * as blender from "../src/blender/blender.mjs";
import { validateGltf } from "../src/blender/gltf.mjs";
import { KIE_TOOL, godotBinary, tmp } from "./helpers/util.mjs";

function project() {
  const dir = tmp("kie-assets-");
  writeFileSync(join(dir, "project.godot"), '[application]\nconfig/name="assets-test"\n');
  mkdirSync(join(dir, ".git"));
  return dir;
}

function isolate() {
  process.env.KIE_HOME = tmp("kie-home-");
  delete process.env.KIE_BLENDER_SCRIPTS;
}

function fakeBlender(mode = "ok") {
  const dir = tmp("kie-fake-blender-");
  const exe = join(dir, "blender");
  writeFileSync(exe, `#!/bin/sh\nFAKE_BLENDER_MODE=${mode} exec "${process.execPath}" "${join(KIE_TOOL, "test", "helpers", "fake-blender.mjs")}" "$@"\n`);
  chmodSync(exe, 0o755);
  process.env.KIE_BLENDER = exe;
}

// A minimal valid GLB: one triangle, indexed.
function minimalGlb({ index = [0, 1, 2], pos = [0, 0, 0, 1, 0, 0, 0, 1, 0], minmax = true, nodeName = "Tri" } = {}) {
  const bin = Buffer.alloc(36 + 8);
  pos.forEach((v, i) => bin.writeFloatLE(v, i * 4));
  index.forEach((v, i) => bin.writeUInt16LE(v, 36 + i * 2));
  const json = {
    asset: { version: "2.0", generator: "kie-test" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: nodeName, mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", ...(minmax ? { min: [0, 0, 0], max: [1, 1, 0] } : {}) },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  return glbFrom(json, bin);
}

function glbFrom(json, bin) {
  let j = Buffer.from(JSON.stringify(json));
  j = Buffer.concat([j, Buffer.alloc((4 - (j.length % 4)) % 4, 0x20)]);
  const total = 12 + 8 + j.length + 8 + bin.length;
  const h = Buffer.alloc(12);
  h.write("glTF", 0, "latin1");
  h.writeUInt32LE(2, 4);
  h.writeUInt32LE(total, 8);
  const ch = (len, type) => {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(len, 0);
    b.writeUInt32LE(type, 4);
    return b;
  };
  return Buffer.concat([h, ch(j.length, 0x4e4f534a), j, ch(bin.length, 0x004e4942), bin]);
}

function parseGlb(buf) {
  const n = buf.readUInt32LE(12);
  return { json: JSON.parse(buf.toString("utf8", 20, 20 + n)), bin: buf.subarray(28 + n) };
}

test("gltf: a valid file passes; each kind of corruption is reported", () => {
  const dir = tmp("kie-gltf-");
  const write = (name, buf) => (writeFileSync(join(dir, name), buf), join(dir, name));
  const ok = validateGltf(write("ok.glb", minimalGlb()));
  assert.equal(ok.valid, true, ok.errors.join("; "));
  assert.equal(ok.stats.triangles, 1);
  assert.equal(ok.stats.render_primitives, 1);

  const broken = (mutate) => {
    const { json, bin } = parseGlb(minimalGlb());
    mutate(json, bin);
    return validateGltf(write("bad.glb", glbFrom(json, bin)));
  };
  const cases = [
    [(j) => (j.asset.version = "1.0"), /asset.version/],
    [(j) => (j.nodes[0].mesh = 7), /meshes\[7\]/],
    [(j) => (j.accessors[0].count = 99), /needs .* bytes/],
    [(j) => delete j.accessors[0].min, /min\/max/],
    [(j) => (j.bufferViews[1].byteLength = 200), /past buffer/],
    [(j) => (j.nodes = [{ name: "a", children: [1] }, { name: "b", children: [0] }]), /cycle|two parents/],
    [(j) => (j.images = [{ uri: "../../etc/passwd" }]), /leaves the asset folder/],
    [(j) => (j.images = [{ uri: "missing.png" }]), /missing/],
    [(j) => delete j.meshes[0].primitives[0].attributes.POSITION, /no POSITION/],
    [(j, b) => b.writeUInt16LE(9, 36), /index 9 .* vertex count 3/],
    [(j, b) => b.writeFloatLE(NaN, 0), /NaN/],
  ];
  for (const [mutate, re] of cases) {
    const r = broken(mutate);
    assert.equal(r.valid, false, String(re));
    assert.ok(r.errors.some((e) => re.test(e)), `${re} in ${r.errors}`);
  }
  // Header-level damage
  const g = minimalGlb();
  const trunc = validateGltf(write("trunc.glb", g.subarray(0, g.length - 10)));
  assert.equal(trunc.valid, false);
  assert.match(trunc.errors[0], /unreadable/);
  // Collision-only meshes are not counted as drawn.
  const col = validateGltf(write("col.glb", minimalGlb({ nodeName: "Box-convcolonly" })));
  assert.equal(col.stats.render_primitives, 0);
  assert.equal(col.stats.collision_only_triangles, 1);
});

test("gltf: seeded fuzzing never crashes the validator", () => {
  const dir = tmp("kie-gltf-fuzz-");
  const base = minimalGlb();
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  let invalid = 0;
  for (let i = 0; i < 300; i++) {
    const b = Buffer.from(base);
    const flips = 1 + Math.floor(rnd() * 6);
    for (let k = 0; k < flips; k++) b[Math.floor(rnd() * b.length)] = Math.floor(rnd() * 256);
    const p = join(dir, `f${i}.glb`);
    writeFileSync(p, b);
    const r = validateGltf(p); // must return, never throw
    assert.equal(typeof r.valid, "boolean");
    if (!r.valid) invalid++;
  }
  assert.ok(invalid > 100, `most random corruptions are detected (${invalid}/300)`);
});

test("assets: budgets compare exported numbers with the profile", () => {
  const budget = assets.budgetFor(project(), "intel-mbp-2019-dev", "prop");
  const build = {
    analysis: { objects: [{ tris: 5000, material_slots: 3 }] },
    materials: { materials: [{ images: [{ size: [4096, 4096] }] }], estimated_texture_vram_bytes: 4096 * 4096 * 4 * 4 / 3 },
    collision: [{ object: "Box", verts: 100 }],
    export: { bytes: 2 * 1024 * 1024 },
  };
  const r = assets.checkBudget(build, { stats: { render_triangles: 5000, vertices: 6000, render_primitives: 3 } }, budget);
  assert.equal(r.ok, false);
  const failed = r.rows.filter((x) => !x.ok).map((x) => x.metric.split(":")[0]).sort();
  assert.deepEqual(failed, ["collision_verts", "draw_calls", "export_kb", "lods", "material_slots", "texture_max_size", "texture_vram_mb", "triangles", "vertices"]);
  const small = assets.checkBudget({ analysis: { objects: [{ tris: 100, material_slots: 1 }] }, materials: { materials: [], estimated_texture_vram_bytes: 0 }, export: { bytes: 1000 } }, { stats: { render_triangles: 100, vertices: 120, render_primitives: 1 } }, budget);
  assert.equal(small.ok, true);
  assert.throws(() => assets.budgetFor(project(), "nope", "prop"), /Unknown budget profile/);
});

test("assets: manifest and paths are validated; symlinks cannot lead exports outside", () => {
  isolate();
  const ws = project();
  writeFileSync(join(ws, "a.blend"), "x");
  assert.throws(() => assets.addAsset(ws, { id: "Bad Id", source: "a.blend", target: "res://a.glb" }), /asset id/);
  assert.throws(() => assets.addAsset(ws, { id: "a", source: "a.blend", target: "../a.glb" }), /outside the workspace/);
  assert.throws(() => assets.addAsset(ws, { id: "a", source: "nope.blend", target: "res://a.glb" }), /does not exist/);
  assets.addAsset(ws, { id: "a", source: "a.blend", target: "res://a.glb" });
  assets.addAsset(ws, { id: "a", source: "a.blend", target: "res://b.glb" });
  assert.equal(assets.readManifest(ws).assets.length, 1, "same id replaces");
  writeFileSync(join(ws, ".kie", "assets.json"), JSON.stringify({ assets: [{ id: "x", source: "a.blend", target: "res://x.glb" }, { id: "x", source: "a.blend", target: "res://y.glb" }] }));
  assert.throws(() => assets.readManifest(ws), /duplicate asset id/);
  // Symlink traversal: a folder inside the project that points outside it.
  const outside = tmp("kie-outside-");
  symlinkSync(outside, join(ws, "linked"));
  assert.throws(() => blender.checkTarget(ws, "res://linked/escape.glb"), /symlinks/);
  assert.throws(() => blender.checkTarget(ws, "res://linked/sub/escape.glb"), /symlinks/);
});

test("assets: procgen refuses bad generators, paths outside the workspace and overwrites", async () => {
  isolate();
  fakeBlender();
  const ws = project();
  await assert.rejects(blender.procgen(ws, { generator: "castle", target: "res://c.glb" }), /Unknown generator/);
  await assert.rejects(blender.procgen(ws, { generator: "road", seed: -1, target: "res://c.glb" }), /seed/);
  await assert.rejects(blender.procgen(ws, { generator: "road", save_blend: "../road.blend" }), /outside the workspace/);
  await assert.rejects(blender.procgen(ws, { generator: "road", save_blend: "art/road.txt" }), /\.blend/);
  writeFileSync(join(ws, "road.blend"), "keep me");
  await assert.rejects(blender.procgen(ws, { generator: "road", save_blend: "road.blend" }), /exists/);
  assert.equal(readFileSync(join(ws, "road.blend"), "utf8"), "keep me");
});

test("assets: Godot import status follows the import metadata", () => {
  const ws = project();
  mkdirSync(join(ws, "m"));
  writeFileSync(join(ws, "m", "a.glb"), "v1");
  assert.equal(assets.importStatus(ws, "res://m/a.glb").state, "not imported");
  assert.equal(assets.importStatus(ws, "res://m/none.glb").state, "missing");
  const md5 = (s) => createHash("md5").update(s).digest("hex");
  writeFileSync(join(ws, "m", "a.glb.import"), '[remap]\n\nimporter="scene"\npath="res://.godot/imported/a.glb-0123.scn"\n');
  assert.equal(assets.importStatus(ws, "res://m/a.glb").state, "pending");
  mkdirSync(join(ws, ".godot", "imported"), { recursive: true });
  writeFileSync(join(ws, ".godot", "imported", "a.glb-0123.md5"), `source_md5="${md5("v1")}"\ndest_md5="x"\n`);
  assert.equal(assets.importStatus(ws, "res://m/a.glb").state, "imported");
  writeFileSync(join(ws, "m", "a.glb"), "v2");
  assert.equal(assets.importStatus(ws, "res://m/a.glb").state, "pending", "new bytes not imported yet");
});

test("assets: a Blender that hangs or fails does not stop other assets or touch old outputs", async () => {
  isolate();
  const ws = project();
  writeFileSync(join(ws, "a.blend"), "a");
  writeFileSync(join(ws, "b.blend"), "b");
  mkdirSync(join(ws, "m"));
  writeFileSync(join(ws, "m", "a.glb"), "previous good export");
  assets.addAsset(ws, { id: "a", source: "a.blend", target: "res://m/a.glb", timeout_ms: 1500 });
  assets.addAsset(ws, { id: "b", source: "b.blend", target: "res://m/b.glb", timeout_ms: 1500 });
  fakeBlender("hang");
  const r = await assets.buildAll(ws);
  assert.equal(r.failed, 2);
  assert.match(r.results[0].error, /timed out/);
  assert.equal(readFileSync(join(ws, "m", "a.glb"), "utf8"), "previous good export");
  fakeBlender("fail");
  const r2 = await assets.buildAll(ws, { id: "b" });
  assert.match(r2.results[0].error, /fake failure/);
  await assert.rejects(assets.buildAll(ws, { id: "zzz" }), /No asset zzz/);
});

// ---------------------------------------------------------------------------------------------
// End to end with a real Blender

function realBlender() {
  delete process.env.KIE_BLENDER;
  if (process.env.KIE_TEST_BLENDER) process.env.KIE_BLENDER = process.env.KIE_TEST_BLENDER;
  const b = blender.findBlender();
  return b && !/fake/.test(b.line) ? b : null;
}

const DEFECTS = `
import bpy, bmesh
bpy.ops.wm.read_factory_settings(use_empty=True)
me = bpy.data.meshes.new("Bad")
bm = bmesh.new()
v = [bm.verts.new(c) for c in [(0,0,0),(1,0,0),(1,1,0),(0,1,0),(0.5,0.5,1),(0.5,0.5,-1),(2,0,0),(2,0,0),(3,0,0),(4,0,0),(5,0,0)]]
bm.faces.new((v[0], v[1], v[4]))
bm.faces.new((v[0], v[1], v[5]))
bm.faces.new((v[1], v[0], v[3]))      # third face on edge 0-1, also wound against the first
bm.faces.new((v[8], v[9], v[10]))     # degenerate: collinear
w = [bm.verts.new(c) for c in [(10,0,0),(11,0,0),(11,1,0),(10,1,0),(12,0,0),(12,1,0)]]
bm.faces.new((w[0], w[1], w[2], w[3]))
bm.faces.new((w[1], w[2], w[5], w[4]))  # traverses edge 1-2 in the same direction: flipped neighbour
bm.to_mesh(me)
o = bpy.data.objects.new("Bad", me)
bpy.context.scene.collection.objects.link(o)
m = bpy.data.materials.new("Proc")
m.use_nodes = True
nt = m.node_tree
p = nt.nodes["Principled BSDF"]
noise = nt.nodes.new("ShaderNodeTexNoise")
nt.links.new(noise.outputs["Fac"], p.inputs["Roughness"])
img = bpy.data.images.new("nrm", 300, 300)
img.colorspace_settings.name = "sRGB"
tex = nt.nodes.new("ShaderNodeTexImage")
tex.image = img
nt.links.new(tex.outputs["Color"], p.inputs["Normal"])
me.materials.append(m)
bpy.ops.wm.save_as_mainfile(filepath=args["out"])
`;

test("blender e2e: geometry and material intelligence find planted defects", { timeout: 600000 }, async (t) => {
  isolate();
  if (!realBlender()) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  const ws = project();
  blender.allowScripts(ws, 5);
  await blender.runScript(ws, { code: DEFECTS, script_args: { out: join(ws, "bad.blend") } });
  blender.allowScripts(ws, 0);
  const g = await blender.runOp("analyze", {}, { blend: join(ws, "bad.blend") });
  const codes = new Set(g.issues.map((i) => i.code));
  for (const c of ["non_manifold_edges", "inconsistent_winding", "degenerate_faces", "duplicate_vertices", "loose_vertices", "no_uv"]) assert.ok(codes.has(c), `${c} in ${[...codes]}`);
  assert.equal(g.ok, false);
  const m = await blender.runOp("materials", {}, { blend: join(ws, "bad.blend") });
  const proc = m.materials.find((x) => x.name === "Proc");
  assert.equal(proc.status, "partial");
  const text = proc.problems.join("\n");
  assert.match(text, /roughness is driven by ShaderNodeTexNoise/);
  assert.match(text, /without a Normal Map node/);
  assert.match(text, /not a power of two/);
});

test("blender e2e: procedural factory is deterministic and every generator exports valid glTF", { timeout: 600000 }, async (t) => {
  isolate();
  if (!realBlender()) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  const ws = project();
  for (const g of blender.GENERATORS) {
    const r = await blender.procgen(ws, { generator: g, seed: 5, target: `res://gen/${g}.glb` });
    const v = validateGltf(join(ws, "gen", `${g}.glb`));
    assert.equal(v.valid, true, `${g}: ${v.errors}`);
    assert.ok(r.tris > 0 && r.materials.length > 0, g);
  }
  const a = await blender.procgen(ws, { generator: "modular_building", seed: 11, target: "res://d/a.glb" });
  const b = await blender.procgen(ws, { generator: "modular_building", seed: 11, target: "res://d/b.glb" });
  const c = await blender.procgen(ws, { generator: "modular_building", seed: 12, target: "res://d/c.glb" });
  assert.equal(a.export.files[0].sha256, b.export.files[0].sha256, "same seed, same bytes");
  assert.notEqual(a.export.files[0].sha256, c.export.files[0].sha256);
  // Re-exporting identical content does not rewrite the file (no needless Godot reimport).
  const again = await blender.procgen(ws, { generator: "modular_building", seed: 11, target: "res://d/a.glb" });
  assert.equal(again.export.changed, false);
});

test("blender e2e: asset compiler builds, skips, rebuilds and Godot imports collision and LODs", { timeout: 900000 }, async (t) => {
  isolate();
  if (!realBlender()) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  const ws = project();
  mkdirSync(join(ws, "art"));
  writeFileSync(join(ws, "art", ".gdignore"), "");
  await blender.procgen(ws, { generator: "shipping_container", seed: 1, name: "container", save_blend: "art/container.blend" });
  assets.addAsset(ws, { id: "container", source: "art/container.blend", target: "res://assets/container.glb", category: "prop", collision: { mode: "convex", max_hull_verts: 32 }, lods: { levels: [{ ratio: 0.5 }, { max_tris: 150 }], distances: [15, 40] } });
  const first = await assets.buildAll(ws);
  const r = first.results[0];
  assert.equal(r.gltf_valid, true, JSON.stringify(r.gltf_errors));
  assert.deepEqual(r.outputs.sort(), ["assets/container.glb", "assets/container_lod1.glb", "assets/container_lod2.glb", "assets/container_lods.tscn"]);
  assert.ok(r.collision[0].verts <= 32);
  assert.ok(r.lods[0].levels[2].tris <= 160);
  assert.equal(r.budget_failures.length, 0, JSON.stringify(r.budget_failures));
  assert.equal((await assets.buildAll(ws)).skipped, 1, "unchanged: skipped");
  assert.equal(assets.assetStatus(ws)[0].state, "up to date");
  const future = new Date(Date.now() + 60000);
  utimesSync(join(ws, "art", "container.blend"), future, future);
  assert.equal(assets.assetStatus(ws)[0].state, "up to date", "mtime alone does not make it stale: content key");
  await blender.procgen(ws, { generator: "shipping_container", seed: 2, name: "container", save_blend: "art/container.blend", overwrite: true });
  assert.equal(assets.assetStatus(ws)[0].state, "stale");
  const second = await assets.buildAll(ws);
  assert.equal(second.built, 1);
  assert.equal(assets.assetHistory(ws, "container").length, 2);

  const godot = process.env.KIE_TEST_GODOT ?? godotBinary();
  if (!godot) return t.diagnostic("no Godot binary: import checks skipped");
  execFileSync(godot, ["--headless", "--path", ws, "--import"], { stdio: "ignore", timeout: 300000 });
  assert.equal(assets.importStatus(ws, "res://assets/container.glb").state, "imported");
  writeFileSync(join(ws, "check.gd"), `extends SceneTree
func _init():
	var c = load("res://assets/container.glb").instantiate()
	var shapes = c.find_children("*", "CollisionShape3D", true, false)
	print("KIE_SHAPES ", shapes.size(), " ", shapes[0].shape.get_class() if shapes.size() else "")
	var l = load("res://assets/container_lods.tscn").instantiate()
	for p in ["LOD0/container", "LOD1/container_LOD1", "LOD2/container_LOD2"]:
		var m = l.get_node_or_null(p)
		print("KIE_LOD ", p, " ", m.visibility_range_begin if m else -1, " ", m.visibility_range_end if m else -1)
	c.free()
	l.free()
	quit(0)
`);
  const outText = execFileSync(godot, ["--headless", "--path", ws, "-s", "check.gd"], { encoding: "utf8", timeout: 120000 });
  assert.match(outText, /KIE_SHAPES 1 ConvexPolygonShape3D/);
  assert.match(outText, /KIE_LOD LOD0\/container 0(\.0)? 15(\.0)?\n/);
  assert.match(outText, /KIE_LOD LOD1\/container_LOD1 15(\.0)? 40(\.0)?\n/);
  assert.match(outText, /KIE_LOD LOD2\/container_LOD2 40(\.0)? 0(\.0)?\n/);
  // Clean removes generated files and keeps the main export.
  const cl = assets.cleanAsset(ws, "container");
  assert.ok(cl.removed.includes("assets/container_lod1.glb"));
  assert.ok(existsSync(join(ws, "assets", "container.glb")));
  assert.ok(!existsSync(join(ws, "assets", "container_lods.tscn")));
});

test("blender e2e: live export on save is atomic and skips identical output", { timeout: 600000 }, async (t) => {
  isolate();
  const b = realBlender();
  if (!b) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  const ws = project();
  await blender.procgen(ws, { generator: "fence", seed: 3, save_blend: "fence.blend" });
  const status = join(ws, ".kie", "blender", "live-status.json");
  mkdirSync(join(ws, ".kie", "blender", "tmp"), { recursive: true });
  const req = join(ws, "live.json");
  writeFileSync(req, JSON.stringify({ op: "live", args: { links: [{ target: join(ws, "m", "fence.glb"), format: "GLB" }, { target: join(ws, "loop.blend") }], status_path: status, source: join(ws, "fence.blend"), tmp_root: join(ws, ".kie", "blender", "tmp") } }));
  const save = join(ws, "save.py");
  writeFileSync(save, "import bpy\nbpy.ops.wm.save_mainfile()\nbpy.ops.wm.save_mainfile()\n");
  execFileSync(b.executable, ["--background", "--factory-startup", join(ws, "fence.blend"), "--python", blender.BRIDGE_SCRIPT, "--python", save, "--", req, join(ws, "live.out.json")], { stdio: "ignore", timeout: 300000 });
  const s = JSON.parse(readFileSync(status, "utf8"));
  assert.equal(s.exports, 2, "two saves, two export passes");
  assert.equal(s.unchanged_skips, 1, "second save produced identical bytes: file not replaced");
  assert.equal(s.results.length, 1, "a .blend target is never written by the save handler (no save loop)");
  assert.equal(validateGltf(join(ws, "m", "fence.glb")).valid, true);
  assert.equal(JSON.parse(readFileSync(join(ws, "live.out.json"), "utf8")).result.links, 1);
});
