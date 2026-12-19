// Semantic Debugger: real Godot 4.8 log output becomes a compact, deduplicated, located pack.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { diagnosticPack, parseGodotLog } from "../src/debug/debugger.mjs";
import { recordEpisode } from "../src/knowledge/knowledge.mjs";
import { insideWorkspace } from "../src/project.mjs";
import { fixtureRepo, mcpClient, tmp } from "./helpers/util.mjs";

const LOG = readFileSync(new URL("./fixtures-logs/godot48-nil-access.log", import.meta.url), "utf8");

test("parses and dedupes a real Godot 4.8 script error log", () => {
  const d = parseGodotLog(LOG);
  assert.equal(d.length, 1);
  assert.equal(d[0].count, 5);
  assert.equal(d[0].file, "res://scripts/player.gd");
  assert.equal(d[0].line, 19);
  assert.equal(d[0].stack[0].fn, "_process");
  const mixed = parseGodotLog('ERROR: Condition "p_index < 0" is true.\n   at: get_child (scene/main/node.cpp:1700)\nWARNING: x\n   at: f (a.cpp:1)\n');
  assert.deepEqual(mixed.map((x) => x.severity), ["error", "warning"]);
});

test("pack locates the error in source, adds simulation findings, changes and memory, within budget", () => {
  const repo = fixtureRepo("basic2d");
  const p = join(repo, "scripts/player.gd");
  writeFileSync(p, readFileSync(p, "utf8") + "\n\nvar target: Node2D = null\n\nfunc _process(_delta: float) -> void:\n\tvar d := target.position.distance_to(position)\n");
  recordEpisode(repo, { kind: "failed-approach", title: "Target tracking via _process", body: "Target was null before the level loaded.", files: ["scripts/player.gd"] });
  const sim = { scenario: "smoke", ok: false, determinism: { deterministic: false, first_divergence: { frame: 120 } }, regression: [{ metric: "fps", baseline: 60, current: 40, change_pct: -33, regressed: true, params: {} }], raw_runs: [{ seed: 1, params: {}, exit_code: 1, done: false, timed_out: false, asserts: [{ name: "player_alive", ok: false, message: "hp <= 0" }], errors: LOG.split("\n").slice(2, 6) }] };
  const pack = diagnosticPack(repo, { log: LOG, sim, budget: 1500 });
  const t = pack.text;
  assert.match(t, /SCRIPT ERROR ×6/, "log and sim errors are deduplicated together");
  assert.match(t, /scripts\/player\.gd:19 in function _process/);
  assert.match(t, />\s+19\| \tvar d := target\.position/);
  assert.match(t, /check failed: player_alive/);
  assert.match(t, /NOT deterministic: first divergence/);
  assert.match(t, /regression: fps 60 → 40/);
  assert.match(t, /uncommitted edits/);
  assert.match(t, /Target tracking via _process/);
  assert.ok(pack.tokens_estimated <= 1500);
  assert.ok(pack.tokens_estimated < LOG.length / 4, "smaller than the raw log");
  // Tiny budget still gives a valid, truncated pack.
  assert.ok(diagnosticPack(repo, { log: LOG, budget: 40 }).tokens_estimated <= 40);
});

test("tool paths are confined to the workspace, symlinks included", () => {
  const repo = fixtureRepo("basic2d");
  const outside = tmp();
  writeFileSync(join(outside, "secret.log"), "x");
  symlinkSync(outside, join(repo, "link"));
  assert.throws(() => insideWorkspace(repo, "../x"), /outside/);
  assert.throws(() => insideWorkspace(repo, "/etc/passwd"), /outside/);
  assert.throws(() => insideWorkspace(repo, "link/secret.log"), /outside/);
  assert.throws(() => insideWorkspace(repo, "link/new/file"), /outside/);
  mkdirSync(join(repo, "logs"));
  assert.equal(insideWorkspace(repo, "logs/new.log").endsWith("/logs/new.log"), true);
});

test("MCP kie_debug_pack answers and refuses paths outside the workspace", async () => {
  const repo = fixtureRepo("basic2d");
  const c = mcpClient(repo);
  try {
    await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    const r = await c.call("kie_debug_pack", { log_text: LOG });
    assert.match(r.text, /Invalid access to property/);
    const bad = await c.call("kie_debug_pack", { log_file: "../../../etc/passwd" });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /outside the workspace/);
  } finally {
    c.close();
  }
});

test("security: scenarios cannot run code or read files outside the project", async () => {
  const { checkRunTarget, loadScenario } = await import("../src/sim/sim.mjs");
  const repo = fixtureRepo("basic2d");
  assert.throws(() => loadScenario(repo, "../../etc/passwd"), /outside|Bad scenario/);
  assert.throws(() => loadScenario(repo, "/etc/hosts"), /outside/);
  assert.throws(() => checkRunTarget(repo, { script: "/tmp/evil.gd" }), /res:\/\//);
  assert.throws(() => checkRunTarget(repo, { scene: "res://../../x.tscn" }), /res:\/\//);
  assert.throws(() => checkRunTarget(repo, { project: "/tmp" }), /outside/);
  assert.throws(() => checkRunTarget(repo, { scene: "res://main.tscn", frames: 1e9 }), /frames/);
  assert.equal(checkRunTarget(repo, { scene: "res://main.tscn" }), insideWorkspace(repo, "."));
});
