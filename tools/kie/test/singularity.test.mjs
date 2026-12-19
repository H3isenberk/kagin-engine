// Singularity: bounded, ranked, read-only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { singularity, renderSingularity } from "../src/singularity/singularity.mjs";

function project() {
  const dir = mkdtempSync(join(tmpdir(), "kie-sing-"));
  mkdirSync(join(dir, "scenes"), { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "project.godot"), "config_version=5\n");
  let scene = '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://gone.gd" id="1"]\n\n[node name="Root" type="Node3D"]\nscript = ExtResource("1")\n';
  for (let i = 0; i < 6; i++) scene += `\n[node name="S${i}" type="CollisionShape3D" parent="."]\n`;
  writeFileSync(join(dir, "scenes/a.tscn"), scene);
  writeFileSync(join(dir, "assets/one.png"), Buffer.alloc(64, 1));
  writeFileSync(join(dir, "assets/two.png"), Buffer.alloc(64, 1));
  return dir;
}
const listing = (dir) => readdirSync(dir, { recursive: true }).filter((p) => !p.startsWith(".kie")).sort().join("\n");

test("singularity: ranked, grouped, bounded by limit, nothing changed", () => {
  const dir = project();
  const before = listing(dir);
  const r = singularity(dir, { sources: ["spectre", "assets"] });
  assert.equal(r.applied, 0);
  assert.equal(r.proposals[0].severity, "error", "errors rank first");
  assert.match(r.proposals[0].title, /missing-resource/);
  const shapes = r.proposals.find((p) => p.title.includes("shape-missing"));
  assert.match(shapes.title, /6 nodes/, "identical findings in one scene are one proposal");
  assert.ok(r.proposals.some((p) => p.source === "assets" && /duplicate/.test(p.title)));
  assert.ok(r.proposals.every((p, i) => i === 0 || r.proposals[i - 1].score >= p.score));
  const one = singularity(dir, { sources: ["spectre", "assets"], limit: 1 });
  assert.equal(one.proposals.length, 1);
  assert.equal(one.dropped, one.found - 1);
  assert.match(renderSingularity(one), /No project file was changed/);
  assert.equal(listing(dir), before);
});

test("singularity: time budget and unknown sources are reported, not fatal", () => {
  const dir = project();
  const r = singularity(dir, { sources: ["nope", "spectre", "assets"], budgetMs: -1 });
  assert.match(r.sources[0].status, /unknown/);
  assert.match(r.sources[1].status, /time budget/);
  assert.equal(r.proposals.length, 0);
});
