// Model Studio: recipe validation, geometric checks, pictures, export, the agent tools.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mcpClient, tmp, writeFiles } from "./helpers/util.mjs";
import { RecipeError, resolveRecipe } from "../src/model/recipe.mjs";
import { buildModel, checkModel, look } from "../src/model/model.mjs";
import { findBlender } from "../src/blender/blender.mjs";
import { validateGltf } from "../src/blender/gltf.mjs";

const real = findBlender();
const skip = real && !/fake/.test(real.line) ? false : "no Blender on this machine";
const wood = { wood: { color: "#6b4f36" }, stone: { color: "#888888" } };
const R = (parts, more = {}) => ({ name: "m", materials: wood, parts: parts.map((p) => ({ shape: "box", size: [1, 1, 1], material: "wood", ...p })), ...more });
const problems = (recipe, o) => { try { resolveRecipe(recipe, o); return []; } catch (e) { assert.ok(e instanceof RecipeError, e.stack); return e.problems; } };
function ws(style) {
  const d = tmp("kie-model-");
  writeFiles(d, { "project.godot": "config_version=5\n" });
  mkdirSync(join(d, ".git"));
  if (style) writeFiles(d, { ".kie/style.json": JSON.stringify(style) });
  return d;
}

test("recipe: every mistake is reported at once, with its place and a suggestion", () => {
  const p = problems({ name: "a b", parts: [{ id: "a", shape: "bxo", material: "wod" }, { id: "b", shape: "cylinder", radius: "=q/2", height: 0, material: "wood", on: { part: "c", side: "tpo" } }, { id: "c", shape: "box", size: [1, 1], material: "wood", on: { part: "b" } }, { id: "c", shape: "box", size: [1, 1, 1], material: "wood", at: [0, 0, 0], on: { part: "b" }, colour: 1 }], materials: wood }).join("\n");
  for (const re of [/^name:/m, /"bxo" is not a shape\. Did you mean "box"/, /"wod" is not defined\. Did you mean "wood"/, /unknown name "q"/, /height: 0 is outside/, /"tpo" is not a side/, /size: must be three numbers/, /"c" is used twice/, /not both/, /no field "colour"/]) assert.match(p, re);
  assert.match(problems(R([{ id: "a", on: { part: "b" } }, { id: "b", on: { part: "a" } }])).join(), /loop: a -> b -> a/);
  assert.match(problems(R([{ id: "a", repeat: { count: 500, step: [1, 0, 0] }, mirror: ["x", "y"] }, { id: "b", repeat: { count: 500, step: [1, 0, 0] } }])).join(), /2500 copies/);
  assert.match(problems(R([{ id: "a", shape: "extrude", points: [[0, 0], [1, 1], [1, 0], [0, 1]], depth: 1, size: undefined }])).join(), /crosses itself/);
});

test("recipe: formulas are data, parameters override, order follows attachments, style materials apply", () => {
  const r = resolveRecipe(R([{ id: "top", size: [1, 1, "=h/2"], on: { part: "base", side: "top-left" } }, { id: "base", size: [1, 1, "=h"] }], { params: { h: 4 } }), { params: { h: 6 } });
  assert.deepEqual(r.parts.map((p) => [p.id, p.size[2]]), [["base", 6], ["top", 3]]);
  assert.deepEqual(r.parts[1].anchor, ["bottom"], "a part on an edge of the top still stands on it");
  for (const f of ["=process.exit(1)", "=rand()", "=constructor", "1+1", "=1/0*"]) assert.ok(problems(R([{ id: "a", size: [1, 1, f] }])).length, f);
  assert.match(problems(R([{ id: "a" }]), { params: { nope: 1 } }).join(), /no such parameter/);
  const s = resolveRecipe(R([{ id: "a", material: "brick" }, { id: "b" }]), { style: { materials: { brick: { color: "#aa3311" } } } });
  assert.deepEqual([Object.keys(s.materials), s.off_style], [["brick", "wood"], ["wood"]]);
});

test("model studio: floating, separate, sunk, hidden, flickering, missed and wrong-sized are told apart", { skip, timeout: 180000 }, async () => {
  const d = ws();
  const kinds = async (parts, more) => { const r = await checkModel(d, { recipe: R(parts, more) }); return { r, k: r.problems.filter((p) => p.kind !== "draw-calls").map((p) => [p.severity, p.kind].join(" ")).sort() }; };
  const [ok, float, sep, misc, size] = await Promise.all([
    // A bar that crosses a post, corners nowhere near it; a mirrored pair; a beam between two parts.
    kinds([{ id: "post", size: [0.2, 0.2, 3] }, { id: "bar", size: [3, 0.1, 0.1], on: { part: "post", side: "top" } }, { id: "foot", size: [0.4, 0.4, 0.2], at: [1, 0, 0], mirror: ["x"] }, { id: "brace", shape: "beam", size: undefined, from: { part: "foot", side: "top" }, to: [0, 0, 1.5], width: 0.1, mirror: ["x"] }]),
    kinds([{ id: "base", size: [4, 4, 1] }, { id: "lamp", size: [0.2, 0.2, 0.2], at: [0, 0, 1.25] }, { id: "ghost", size: [0.2, 0.2, 0.2], at: [1, 0, 3], free: true }]),
    kinds([{ id: "wall", size: [4, 0.2, 3] }, { id: "ladder", size: [0.4, 0.05, 2.9], at: [0, 0.13, 0] }]),
    kinds([{ id: "box", size: [2, 2, 2], at: [0, 0, -0.5], cut: [{ shape: "box", size: [0.1, 0.1, 0.1], at: [5, 0, 0] }] }, { id: "core", size: [0.5, 0.5, 0.5], at: [0, 0, 0.2] }, { id: "plate", material: "stone", size: [1, 0.1, 1], at: [0, -0.95, 0] }]),
    kinds([{ id: "a", size: [2, 1, 1] }], { size: [2, 1, 1.5], max_tris: 12 }),
  ]);
  assert.deepEqual(ok.k, [], JSON.stringify(ok.r.problems));
  assert.equal(ok.r.connected_groups, 1);
  assert.deepEqual(float.k, ["error floating"]);
  const f = float.r.problems[0];
  assert.deepEqual([f.part, f.gap_m, f.fix.move], ["lamp", 0.25, [0, 0, -0.25]]);
  assert.deepEqual(sep.k, ["warning separate"]);
  assert.equal(sep.r.problems[0].gap_m, 0.005, "a small gap between long parts is measured exactly");
  assert.deepEqual(misc.k, ["error below-ground", "info hidden", "warning cut-missed", "warning flicker"]);
  assert.deepEqual(size.k, ["error size"]);
});

test("model studio: errors block the export; a clean model is valid, outward-facing and reproducible", { skip, timeout: 180000 }, async () => {
  const d = ws();
  const bad = await buildModel(d, { recipe: R([{ id: "a" }, { id: "b", at: [0, 0, 5] }]), target: "res://models/bad.glb" });
  assert.match(bad.not_exported, /1 error/);
  assert.ok(!existsSync(join(d, "models", "bad.glb")));
  const recipe = R([{ id: "hall", size: [4, 3, 2], cut: [{ shape: "box", size: [1, 1, 1.5], at: [0, -1.5, -0.25] }], bevel: 0.02 }, { id: "fin", shape: "wedge", size: [0.5, 1, 1], on: { part: "hall", side: "top", offset: [1, 0, 0] }, mirror: ["x"], material: "stone" }, { id: "pipe", shape: "tube", size: undefined, radius: 0.2, thickness: 0.05, height: 1, on: { part: "hall", side: "top" } }]);
  const a = await buildModel(d, { recipe, target: "res://models/m.glb" });
  assert.equal(a.ok, true, JSON.stringify(a.problems));
  assert.deepEqual([a.res_path, a.size_m], ["res://models/m.glb", [4, 3, 3]]);
  const glb = join(d, "models", "m.glb");
  const v = validateGltf(glb);
  assert.equal(v.valid, true);
  assert.equal(v.stats.triangles, a.tris);
  assert.ok(volume(readFileSync(glb)) > 15, "faces point outwards, also on mirrored copies");
  const b = await buildModel(d, { recipe, target: "res://models/m.glb" });
  assert.equal(b.export.changed, false, "the same recipe gives the same file");
  const seen = await look(d, "models/m.glb");
  assert.ok(statSync(join(d, seen.look.image)).size > 5000);
  assert.deepEqual(seen.size_m, [4, 3, 3]);
  await assert.rejects(buildModel(d, { recipe, target: "../out.glb" }), /outside the workspace/);
  await assert.rejects(look(d, "../../etc/x.glb"), /outside the workspace/);
  await assert.rejects(buildModel(d, { file: "/etc/hosts", target: "res://x.glb" }), /workspace|json/i);
  writeFileSync(join(d, "keep.blend"), "somebody's work");
  await assert.rejects(buildModel(d, { recipe, save_blend: "keep.blend" }), /may hold somebody's edits/);
  assert.equal(readFileSync(join(d, "keep.blend"), "utf8"), "somebody's work");
});

test("agents get the picture itself, not only its path", { skip, timeout: 120000 }, async () => {
  const c = mcpClient(ws());
  try {
    const r = await c.request("tools/call", { name: "model_check", arguments: { recipe: R([{ id: "a" }]) } });
    assert.deepEqual(r.result.content.map((x) => x.type), ["text", "image"]);
    const img = r.result.content[1];
    assert.equal(img.mimeType, "image/jpeg");
    assert.deepEqual([...Buffer.from(img.data, "base64").subarray(0, 2)], [0xff, 0xd8]);
    const e = await c.call("model_check", { recipe: { name: "x", parts: [] } });
    assert.ok(e.isError && /at least one part/.test(e.text));
  } finally { c.close(); }
});

/** Signed volume of a .glb's triangles: positive when the faces point outwards. */
function volume(buf) {
  const len = buf.readUInt32LE(12), g = JSON.parse(buf.subarray(20, 20 + len)), bin = buf.subarray(28 + len);
  const read = (i) => { const a = g.accessors[i], v = g.bufferViews[a.bufferView], o = (v.byteOffset ?? 0) + (a.byteOffset ?? 0), n = a.type === "VEC3" ? 3 : 1; return Array.from({ length: a.count * n }, (_, k) => a.componentType === 5126 ? bin.readFloatLE(o + k * 4) : a.componentType === 5125 ? bin.readUInt32LE(o + k * 4) : bin.readUInt16LE(o + k * 2)); };
  let s = 0;
  for (const p of g.meshes[0].primitives) {
    const P = read(p.attributes.POSITION), I = read(p.indices), v = (i) => P.slice(i * 3, i * 3 + 3);
    for (let i = 0; i < I.length; i += 3) { const [a, b, c] = [v(I[i]), v(I[i + 1]), v(I[i + 2])]; s += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6; }
  }
  return s;
}
