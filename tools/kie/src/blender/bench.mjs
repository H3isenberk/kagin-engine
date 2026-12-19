#!/usr/bin/env node
// Blender pipeline benchmark. Usage: node tools/kie/src/blender/bench.mjs <empty-scratch-folder>
// Creates a scratch Godot project there, generates three assets of growing size and measures
// process start, analysis, export, a full asset build and an incremental (skipped) build.
// Reports median/min/max of 3 runs in wall-clock ms. Needs Blender (kie blender status).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import * as A from "./assets.mjs";
import * as b from "./blender.mjs";

const ws = resolve(process.argv[2] ?? "");
if (!process.argv[2] || (existsSync(ws) && readdirSync(ws).length)) {
  console.error("Usage: bench.mjs <empty-scratch-folder>");
  process.exit(2);
}
mkdirSync(`${ws}/art`, { recursive: true });
mkdirSync(`${ws}/.git`);
writeFileSync(`${ws}/project.godot`, '[application]\nconfig/name="kie-blender-bench"\n');
writeFileSync(`${ws}/art/.gdignore`, "");
const info = b.findBlender();
if (!info) throw new Error("Blender not found");
const rows = [];
const time = async (label, f, n = 3) => {
  const ms = [];
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    await f();
    ms.push(performance.now() - s);
  }
  ms.sort((x, y) => x - y);
  rows.push({ label, median_ms: Math.round(ms[1]), min_ms: Math.round(ms[0]), max_ms: Math.round(ms[n - 1]) });
};
await time("process start + no-op", () => b.runOp("procgen_list"));
for (const [g, p] of [["environment_prop", { kind: "crate" }], ["shipping_container", {}], ["modular_building", { floors: 6, bays_x: 8, bays_y: 6 }]]) {
  const r = await b.procgen(ws, { generator: g, seed: 1, params: p, save_blend: `art/${g}.blend`, overwrite: true });
  const id = g.replace(/_/g, "-");
  await time(`${g} (${r.tris} tris): analyze`, () => b.runOp("analyze", {}, { blend: `${ws}/art/${g}.blend` }));
  await time(`${g}: export`, () => b.exportGltf(ws, `art/${g}.blend`, `res://m/${g}.glb`));
  A.addAsset(ws, { id, source: `art/${g}.blend`, target: `res://m/${g}_full.glb`, collision: { mode: "convex" }, lods: { levels: [{ ratio: 0.5 }, { ratio: 0.2 }] } });
  await time(`${g}: asset build (analysis, collision, 2 LODs, validation)`, () => A.buildAll(ws, { id, force: true }));
  await time(`${g}: incremental build (unchanged)`, () => A.buildAll(ws, { id }));
}
console.log(JSON.stringify({ blender: info.line, node: process.version, platform: `${process.platform}-${process.arch}`, rows }, null, 2));
