// Asset classifier: read-only index. Planted duplicates, LOD gaps and references must be found,
// and the scanned folder must be byte-for-byte unchanged afterwards.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classify, parseName, writeIndex } from "../src/assets/classify.mjs";

function glb(triangles) {
  const json = Buffer.from(JSON.stringify({ meshes: [{ primitives: [{ indices: 0 }] }], accessors: [{ count: triangles * 3 }], materials: [{}] }));
  const pad = Buffer.alloc((4 - (json.length % 4)) % 4, 0x20);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(20 + json.length + pad.length, 8);
  head.writeUInt32LE(json.length + pad.length, 12);
  head.writeUInt32LE(0x4e4f534a, 16);
  return Buffer.concat([head, json, pad]);
}
function png(w, h) {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
const listing = (dir) => readdirSync(dir, { recursive: true }).sort().join("\n");

test("parseName: pack, subject, lod and version", () => {
  const n = parseName("t1a_road_bend_lod2_v001.glb");
  assert.deepEqual([n.tokens[0], n.subject, n.lod, n.version], ["t1a", "t1a_road_bend", 2, 1]);
  assert.equal(parseName("car_1.glb").level, 1);
});

test("classify: tags, references, duplicates, LOD problems, texture signals; folder untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "kie-assets-"));
  const g = join(dir, "game");
  mkdirSync(join(g, "assets/models/astra/S"), { recursive: true });
  mkdirSync(join(g, "assets/candidates"), { recursive: true });
  mkdirSync(join(g, "scripts"), { recursive: true });
  writeFileSync(join(g, "project.godot"), "config_version=5\n");
  writeFileSync(join(g, "assets/models/astra/S/t1a_road_bend_lod0_v001.glb"), glb(100));
  writeFileSync(join(g, "assets/models/astra/S/t1a_road_bend_lod0_v001.glb.import"), "[remap]\n");
  writeFileSync(join(g, "assets/models/astra/S/t1a_road_bend_lod2_v001.glb"), glb(300));
  writeFileSync(join(g, "assets/candidates/t1a_road_bend_lod0_v001.glb"), glb(100));
  writeFileSync(join(g, "assets/models/bld_control_tower_lod0_v001.glb"), glb(50));
  writeFileSync(join(g, "assets/big.png"), png(8192, 100));
  writeFileSync(join(g, "scripts/stage.gd"), 'var a = "res://assets/models/astra/S/t1a_road_bend_lod0_v001.glb"\nvar b = "bld_control_tower"\n');
  const before = listing(dir);

  const ix = classify(dir);
  const by = (p) => ix.assets.find((a) => a.path.endsWith(p));
  assert.equal(ix.summary.assets, 5);
  const road = by("astra/S/t1a_road_bend_lod0_v001.glb");
  assert.deepEqual(road.tags_inferred, ["road"]);
  assert.equal(road.reference, "path");
  assert.equal(road.triangles, 100);
  assert.equal(road.res_path, "res://assets/models/astra/S/t1a_road_bend_lod0_v001.glb");
  assert.equal(by("bld_control_tower_lod0_v001.glb").reference, "name-only");
  assert.ok(by("bld_control_tower_lod0_v001.glb").tags_inferred.includes("building"));
  assert.ok(by("bld_control_tower_lod0_v001.glb").signals.some((s) => s.includes(".import")));
  assert.equal(by("big.png").reference, "none");
  assert.ok(by("big.png").signals.some((s) => s.startsWith("oversize")));
  assert.equal(ix.summary.duplicate_groups, 1);
  assert.equal(by("candidates/t1a_road_bend_lod0_v001.glb").stage, "candidate");
  assert.equal(ix.lod_issues.length, 1);
  assert.deepEqual(ix.lod_issues[0].missing, [1]);

  assert.throws(() => writeIndex(ix, join(dir, "index.json")), /outside the scanned folder/);
  writeIndex(ix, join(mkdtempSync(join(tmpdir(), "kie-assets-out-")), "index.json"));
  assert.equal(listing(dir), before, "the scanned folder must not change");
});
