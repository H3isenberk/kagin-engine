// Spectre: static scene checks. Planted defects must be found; clean scenes must stay clean.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spectre, renderSpectre } from "../src/spectre/spectre.mjs";

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "kie-spectre-"));
  mkdirSync(join(dir, "game/scenes"), { recursive: true });
  writeFileSync(join(dir, "game/project.godot"), "config_version=5\n");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "game", name), text);
  return dir;
}

const CLEAN = `[gd_scene load_steps=3 format=3]

[ext_resource type="Script" path="res://main.gd" id="1_a"]

[sub_resource type="BoxShape3D" id="Box_1"]

[node name="Root" type="Node3D"]
script = ExtResource("1_a")

[node name="Body" type="StaticBody3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 2, 0, 0)

[node name="Shape" type="CollisionShape3D" parent="Body"]
shape = SubResource("Box_1")
`;

const BROKEN = `[gd_scene load_steps=3 format=3]

[ext_resource type="Script" path="res://gone.gd" id="1_a"]
[ext_resource type="Texture2D" path="res://main.gd" id="2_b"]

[node name="Root" type="Node3D"]
script = ExtResource("1_a")

[node name="Flat" type="MeshInstance3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0)

[node name="Far" type="Node3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 2e+06, 0, 0)

[node name="Bad" type="Node3D" parent="."]
transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, nan, 0, 0)

[node name="Body" type="RigidBody3D" parent="."]

[node name="Empty" type="CollisionShape3D" parent="."]
shape = SubResource("Nope")

[node name="NoShape" type="CollisionShape2D" parent="."]

[node name="Flat" type="Node3D" parent="."]

[node name="Lost" type="Node3D" parent="Missing/Parent"]
`;

test("spectre: a clean scene has no findings; a res:// project in a subfolder is resolved", () => {
  const dir = project({ "main.gd": "extends Node3D\n", "scenes/clean.tscn": CLEAN });
  const r = spectre(dir);
  assert.equal(r.scenes, 1);
  assert.equal(r.nodes, 3);
  assert.deepEqual(r.findings, []);
});

test("spectre: every planted defect is reported with its check name", () => {
  const dir = project({ "main.gd": "extends Node3D\n", "scenes/clean.tscn": CLEAN, "scenes/broken.tscn": BROKEN });
  const r = spectre(dir);
  const got = (check) => r.findings.filter((f) => f.check === check && f.scene.endsWith("broken.tscn"));
  for (const check of ["missing-resource", "unused-resource", "missing-sub-resource", "duplicate-node", "missing-parent", "non-finite-transform", "zero-scale", "far-from-origin", "shape-missing", "mesh-missing", "body-without-shape"]) {
    assert.ok(got(check).length >= 1, `expected ${check}`);
  }
  assert.equal(got("missing-resource").length, 1, "an existing file must not be reported missing");
  assert.equal(got("zero-scale")[0].node, "Flat");
  assert.equal(got("body-without-shape")[0].severity, "warning");
  assert.ok(r.errors >= 5 && r.warnings >= 4);
  assert.ok(!r.findings.some((f) => f.scene.endsWith("clean.tscn")));
  assert.match(renderSpectre(r), /\[error\] game\/scenes\/broken\.tscn/);
});

test("spectre: one scene by res:// path; paths outside the workspace are refused", () => {
  const dir = project({ "main.gd": "extends Node3D\n", "scenes/clean.tscn": CLEAN, "scenes/broken.tscn": BROKEN });
  assert.equal(spectre(dir, { scene: "res://scenes/clean.tscn" }).scenes, 1);
  assert.throws(() => spectre(dir, { scene: "../../etc/passwd" }), /inside the workspace|not found/);
});
