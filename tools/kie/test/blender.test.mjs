// Blender bridge. Unit tests use a fake Blender executable; the end-to-end tests run a real
// Blender 4.5 (KIE_TEST_BLENDER, or one found by `kie blender status`) and, when a Godot editor
// (KIE_TEST_GODOT, or the KIE build) is present, check that Godot imports the exported glTF.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, statSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as blender from "../src/blender/blender.mjs";
import { KIE_TOOL, godotBinary, mcpClient, tmp } from "./helpers/util.mjs";

function project() {
  const dir = tmp("kie-blender-");
  writeFileSync(join(dir, "project.godot"), '[application]\nconfig/name="blender-test"\n');
  mkdirSync(join(dir, ".git"));
  return dir;
}

function useFakeBlender(mode = "ok") {
  const dir = tmp("kie-fake-blender-");
  const exe = join(dir, "blender");
  writeFileSync(exe, `#!/bin/sh\nFAKE_BLENDER_MODE=${mode} exec "${process.execPath}" "${join(KIE_TOOL, "test", "helpers", "fake-blender.mjs")}" "$@"\n`);
  chmodSync(exe, 0o755);
  process.env.KIE_BLENDER = exe;
  return exe;
}

function isolate() {
  process.env.KIE_HOME = tmp("kie-home-");
  delete process.env.KIE_BLENDER_SCRIPTS;
}

test("blender: finds the executable and reports the version", async () => {
  isolate();
  const exe = useFakeBlender();
  const b = blender.findBlender();
  assert.equal(b.executable, exe);
  assert.equal(b.version, "4.5.9");
  assert.equal(b.lts, true);
  assert.equal(b.recommended, true);
  const s = await blender.status(project());
  assert.equal(s.found, true);
  assert.equal(s.scripts_allowed, false);
});

test("blender: runs Blender as a separate background process with autoexec off", async () => {
  isolate();
  useFakeBlender();
  const ws = project();
  writeFileSync(join(ws, "a.blend"), "x");
  const r = await blender.info(ws, "a.blend");
  assert.equal(r.request.op, "info");
  for (const flag of ["--background", "--factory-startup", "--disable-autoexec"]) assert.ok(r.argv.includes(flag), flag);
  assert.ok(r.argv.includes(join(ws, "a.blend")));
  assert.ok(r.argv.includes(blender.BRIDGE_SCRIPT));
});

test("blender: failures, crashes and hangs come back as clear errors", async () => {
  isolate();
  useFakeBlender("fail");
  await assert.rejects(blender.runOp("info"), /fake failure/);
  useFakeBlender("crash");
  await assert.rejects(blender.runOp("info"), /code 139.*Segmentation/);
  useFakeBlender("hang");
  await assert.rejects(blender.runOp("info", {}, { timeoutMs: 1500 }), /timed out/);
});

test("blender: exports only to .glb/.gltf inside the workspace", async () => {
  isolate();
  useFakeBlender();
  const ws = project();
  writeFileSync(join(ws, "a.blend"), "x");
  await assert.rejects(blender.exportGltf(ws, "a.blend", "../outside.glb"), /outside the workspace/);
  await assert.rejects(blender.exportGltf(ws, "a.blend", "res://m.fbx"), /must end in .glb/);
  await assert.rejects(blender.exportGltf(ws, "a.blend", "res://m.glb", { format: "GLTF_SEPARATE" }), /must end in .gltf/);
  await assert.rejects(blender.exportGltf(ws, "missing.blend", "res://m.glb"), /does not exist/);
  const r = await blender.exportGltf(ws, "a.blend", "res://models/m.glb");
  assert.equal(r.request.args.path, join(ws, "models", "m.glb"));
  assert.equal(r.res_path, "res://models/m.glb");
});

test("blender: links track staleness and are stored relative to the workspace", () => {
  isolate();
  const ws = project();
  const art = tmp("kie-art-");
  writeFileSync(join(art, "crate.blend"), "x");
  const link = blender.addLink(ws, join(art, "crate.blend"), "res://models/crate.glb");
  assert.equal(link.target, "models/crate.glb");
  assert.equal(link.source, join(art, "crate.blend"), "sources outside the workspace stay absolute");
  let [l] = blender.listLinks(ws);
  assert.equal(l.stale, true, "never exported");
  mkdirSync(join(ws, "models"));
  writeFileSync(join(ws, "models", "crate.glb"), "glb");
  [l] = blender.listLinks(ws);
  assert.equal(l.stale, false);
  const future = new Date(Date.now() + 60000);
  utimesSync(join(art, "crate.blend"), future, future);
  [l] = blender.listLinks(ws);
  assert.equal(l.stale, true, "source saved after the export");
  blender.addLink(ws, join(art, "crate.blend"), "res://models/crate.glb");
  assert.equal(blender.listLinks(ws).length, 1, "same target replaces the link");
  assert.equal(blender.removeLink(ws, l.id).removed, 1);
});

test("blender: arbitrary scripts are denied until the person grants them, and audited", async () => {
  isolate();
  useFakeBlender();
  const ws = project();
  await assert.rejects(blender.runScript(ws, { code: "result = 1" }), /not allowed.*allow-scripts/);
  // A project file cannot turn scripts on.
  mkdirSync(join(ws, ".kie"), { recursive: true });
  writeFileSync(join(ws, ".kie", "policy.json"), JSON.stringify({ tools: { blender_run_script: "allow" } }));
  await assert.rejects(blender.runScript(ws, { code: "result = 1" }), /not allowed/);
  const g = blender.allowScripts(ws, 5);
  assert.ok(g.allowed_until);
  assert.equal((statSync(join(process.env.KIE_HOME, "grants", "blender-scripts.json")).mode & 0o777).toString(8), "600");
  const r = await blender.runScript(ws, { code: "result = 1" });
  assert.equal(r.request.op, "run_script");
  // The grant is per workspace.
  await assert.rejects(blender.runScript(project(), { code: "result = 1" }), /not allowed/);
  // policy.json can still turn it off.
  writeFileSync(join(ws, ".kie", "policy.json"), JSON.stringify({ tools: { blender_run_script: "deny" } }));
  await assert.rejects(blender.runScript(ws, { code: "result = 1" }), /policy.json denies/);
  blender.allowScripts(ws, 0);
  const lines = readFileSync(join(ws, ".kie", "blender", "audit.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x));
  assert.deepEqual(lines.map((x) => x.decision), ["denied", "denied", "allowed", "denied"]);
  assert.ok(lines.every((x) => x.sha256?.length === 64));
});

test("blender: MCP server lists blender_* tools and gates scripts", async () => {
  isolate();
  useFakeBlender();
  const ws = project();
  const c = mcpClient(ws, { KIE_HOME: process.env.KIE_HOME, KIE_BLENDER: process.env.KIE_BLENDER });
  try {
    await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const names = (await c.request("tools/list", {})).result.tools.map((t) => t.name);
    for (const n of ["blender_status", "blender_scene_info", "blender_asset_lint", "blender_export_gltf", "blender_link", "blender_sync", "blender_open", "blender_run_script"]) assert.ok(names.includes(n), n);
    assert.equal(JSON.parse((await c.call("blender_status")).text).found, true);
    const denied = await c.call("blender_run_script", { code: "result = 1" });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /not allowed/);
  } finally {
    c.close();
  }
});

// ---------------------------------------------------------------------------------------------
// End to end with a real Blender

function realBlender() {
  delete process.env.KIE_BLENDER;
  if (process.env.KIE_TEST_BLENDER) process.env.KIE_BLENDER = process.env.KIE_TEST_BLENDER;
  const b = blender.findBlender();
  return b && !/fake/.test(b.line) ? b : null;
}

const MAKE_SCENE = `
import bpy
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add(size=2)
c = bpy.context.active_object
c.name = "Crate"
c.scale = (2, 1, 1)
c.modifiers.new("Sub", "SUBSURF").levels = 2
m = bpy.data.materials.new("Wood")
m.use_nodes = True
img = bpy.data.images.new("wood_png", 4, 4)
img.source = "FILE"
img.filepath = "/nonexistent/wood.png"
m.node_tree.nodes.new("ShaderNodeTexImage").image = img
c.data.materials.append(m)
bpy.ops.mesh.primitive_monkey_add(location=(4, 0, 0))
bpy.context.active_object.name = "Suzanne"
bpy.ops.wm.save_as_mainfile(filepath=args["out"])
result = sorted(o.name for o in bpy.data.objects)
`;

test("blender e2e: scene info, lint, glTF export, sync and save-triggered export", { timeout: 600000 }, async (t) => {
  isolate();
  const b = realBlender();
  if (!b) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  const ws = project();
  const art = tmp("kie-art-");
  const blend = join(art, "crate.blend");
  blender.allowScripts(ws, 5);
  const made = await blender.runScript(ws, { code: MAKE_SCENE, script_args: { out: blend } });
  assert.deepEqual(made.result, ["Crate", "Suzanne"]);
  blender.allowScripts(ws, 0);

  const info = await blender.info(ws, blend);
  assert.equal(info.totals.meshes, 2);
  const crate = info.objects.find((o) => o.name === "Crate");
  assert.equal(crate.tris, 12);
  assert.equal(crate.tris_evaluated, 192, "subdivision level 2 applied");
  assert.equal(info.objects.find((o) => o.name === "Suzanne").tris, 968);
  assert.deepEqual(crate.materials, ["Wood"]);
  assert.equal(info.images[0].exists, false);

  const lint = await blender.lint(ws, blend, { max_tris_object: 500 });
  const codes = lint.issues.map((i) => `${i.code}:${i.object ?? ""}`);
  for (const c of ["unapplied_scale:Crate", "missing_texture:", "tris_over_budget:Suzanne", "no_material:Suzanne"]) assert.ok(codes.includes(c), `${c} in ${codes}`);
  assert.equal(lint.ok, false);

  const exp = await blender.exportGltf(ws, blend, "res://models/crate.glb");
  const glb = readFileSync(join(ws, "models", "crate.glb"));
  assert.equal(glb.toString("latin1", 0, 4), "glTF");
  const json = JSON.parse(glb.toString("utf8", 20, 20 + glb.readUInt32LE(12)));
  assert.deepEqual(json.nodes.map((n) => n.name).sort(), ["Crate", "Suzanne"]);
  assert.equal(exp.res_path, "res://models/crate.glb");

  blender.addLink(ws, blend, "res://models/crate.glb");
  assert.equal((await blender.sync(ws)).exported, 0, "up to date");
  const future = new Date(Date.now() + 60000);
  utimesSync(blend, future, future);
  assert.equal((await blender.sync(ws)).exported, 1);

  // Save-triggered export: the same handler blender_open registers, driven in background mode.
  const status = join(ws, ".kie", "blender", "live-status.json");
  const req = join(art, "live.json");
  writeFileSync(req, JSON.stringify({ op: "live", args: { links: [{ target: join(ws, "models", "live.glb"), format: "GLB" }], status_path: status, source: blend } }));
  const save = join(art, "save.py");
  writeFileSync(save, "import bpy\nbpy.data.objects['Suzanne'].location.x = 9\nbpy.ops.wm.save_mainfile()\n");
  execFileSync(b.executable, ["--background", "--factory-startup", blend, "--python", blender.BRIDGE_SCRIPT, "--python", save, "--", req, join(art, "live.out.json")], { stdio: "ignore", timeout: 300000 });
  assert.ok(existsSync(join(ws, "models", "live.glb")), "saving in Blender exported the linked glTF");
  assert.equal(JSON.parse(readFileSync(status, "utf8")).results[0].ok, true);

  // Godot imports the exported glTF (any Godot 4 editor works here: KIE_TEST_GODOT, else the KIE build).
  const godot = process.env.KIE_TEST_GODOT ?? godotBinary();
  if (!godot) return t.diagnostic("no Godot binary: import check skipped");
  writeFileSync(join(ws, "check.gd"), 'extends SceneTree\nfunc _init():\n\tvar ps = load("res://models/crate.glb")\n\tvar n = ps.instantiate().find_children("*", "MeshInstance3D", true, false)\n\tprint("KIE_CHECK ", n.size())\n\tquit(0)\n');
  execFileSync(godot, ["--headless", "--path", ws, "--import"], { stdio: "ignore", timeout: 300000 });
  const outText = execFileSync(godot, ["--headless", "--path", ws, "-s", "check.gd"], { encoding: "utf8", timeout: 120000 });
  assert.match(outText, /KIE_CHECK 2/);
});
