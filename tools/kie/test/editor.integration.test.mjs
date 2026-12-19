// Integration: a real headless KIE editor, its Engine Intelligence Bridge, and the
// godot_* MCP tools through `kie mcp`. Skipped when this machine has no KIE Godot build.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BridgeClient, discoveryPath } from "../src/bridge-client.mjs";
import { fixtureRepo, godotBinary, mcpClient } from "./helpers/util.mjs";

const godot = godotBinary();
const skip = godot ? false : "no KIE Godot build on this machine (set KIE_GODOT)";
let editor;
let project;
let log = "";

before(async () => {
  if (skip) return;
  project = fixtureRepo("basic2d");
  // First open imports the project, then the editor starts the bridge.
  editor = spawn(godot, ["--headless", "--editor", "--path", project], { env: { ...process.env, KIE_AGENT_SERVER: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  editor.stdout.on("data", (d) => (log += d));
  editor.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 120 && !existsSync(discoveryPath(project)); i++) await sleep(500);
  assert.ok(existsSync(discoveryPath(project)), `bridge did not start:\n${log.slice(-2000)}`);
});

after(() => editor?.kill("SIGTERM"));

test("bridge: inspect and edit a scene through the editor's undo history", { skip, timeout: 120000 }, async () => {
  const c = await BridgeClient.fromProject(project).open();
  try {
    const info = await c.call("bridge.info", {});
    assert.match(info.engine.version ?? JSON.stringify(info), /4\.8/);
    await c.call("scene.open", { path: "res://main.tscn" });
    const tree = await c.call("scene.tree", {});
    assert.match(JSON.stringify(tree), /Player/);
    await c.call("node.set", { path: "Player", property: "position", value: [10, 20] });
    assert.match(JSON.stringify(await c.call("node.get", { path: "Player", properties: ["position"] })), /10.*20/);
    await c.call("editor.undo", {});
    assert.match(JSON.stringify(await c.call("node.get", { path: "Player", properties: ["position"] })), /100.*50/);
    const ri = await c.call("resource.info", { path: "res://main.tscn" });
    assert.ok(JSON.stringify(ri).includes("res://scripts/player.gd"), JSON.stringify(ri));
    const dep = (ri.dependencies ?? []).find((d) => d.path === "res://scripts/player.gd");
    assert.ok(dep, "dependency path parsed");
    assert.match(dep.type, /Script/);
    // Destructive tools are denied without a person in headless mode.
    await assert.rejects(c.call("node.delete", { path: "Player" }), /denied|approval|policy/i);
  } finally {
    c.close();
  }
  const audit = readFileSync(join(project, ".godot", "kie", "audit.jsonl"), "utf8");
  assert.match(audit, /node\.set/);
  assert.match(audit, /node\.delete/);
});

test("bridge rejects a wrong token; discovery file is private", { skip, timeout: 30000 }, async () => {
  const { statSync } = await import("node:fs");
  assert.equal(statSync(discoveryPath(project)).mode & 0o777, 0o600);
  const d = JSON.parse(readFileSync(discoveryPath(project), "utf8"));
  const bad = new BridgeClient({ port: d.port, token: "not-the-token" });
  await assert.rejects(bad.open());
  bad.close();
});

test("MCP godot_* tools reach the running editor", { skip, timeout: 60000 }, async () => {
  const m = mcpClient(project);
  try {
    await m.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const tree = await m.call("godot_scene_tree", {});
    assert.equal(tree.isError, false, tree.text);
    assert.match(tree.text, /Player/);
    const errs = await m.call("godot_errors", {});
    assert.equal(errs.isError, false);
  } finally {
    m.close();
  }
});
