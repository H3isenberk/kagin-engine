// Oracle (change impact) and Immune System (project health).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { impact, renderImpact } from "../src/oracle/oracle.mjs";
import { health, importCycles } from "../src/immune/immune.mjs";
import { addKnowledge } from "../src/knowledge/knowledge.mjs";
import { fixtureRepo, git } from "./helpers/util.mjs";

test("impact: removed symbols, confirmed dependents and tests, rules, save format, baselines", () => {
  const repo = fixtureRepo("strategy_sim");
  mkdirSync(join(repo, ".kie/sim/baselines"), { recursive: true });
  writeFileSync(join(repo, ".kie/sim/baselines/economy-baseline.json"), "{}");
  const p = join(repo, "sim/economy.gd");
  writeFileSync(p, readFileSync(p, "utf8").replace(/func total_population/, "func total_people"));
  const r = impact(repo);
  assert.equal(r.changed_files, 1);
  assert.deepEqual(r.api[0].removed, ["total_population"]);
  assert.equal(r.risk, "high");
  const dep = r.dependents.find((d) => d.file === "sim/sim_runner.gd");
  assert.equal(dep?.evidence, "confirmed");
  assert.ok(r.tests.some((t) => t.test === "tests/test_economy.gd" && t.evidence === "confirmed"));
  assert.ok(r.rules.some((x) => x.rule === "sim-seeded-rng"));
  assert.ok(r.baselines.some((b) => b.scenario === "economy-baseline"));
  assert.match(renderImpact(r), /REMOVED total_population/);
  // Explicit file list and a clean tree.
  git(repo, "checkout", "-q", "sim/economy.gd");
  assert.equal(impact(repo).changed_files, 0);
  assert.equal(impact(repo, { files: ["sim/province.gd"] }).dependents.some((d) => d.file === "sim/economy.gd"), true);
});

test("cycle detection", () => {
  const deps = new Map([["a", new Set(["b"])], ["b", new Set(["c"])], ["c", new Set(["a"])], ["d", new Set(["a"])]]);
  assert.deepEqual(importCycles(deps), [["a", "b", "c"]]);
  assert.deepEqual(importCycles(new Map([["x", new Set(["y"])]])), []);
});

test("health finds broken references, cycles, bad config, stale memory; clean fixture has no errors", () => {
  const repo = fixtureRepo("strategy_sim");
  const clean = health(repo);
  assert.equal(clean.errors, 0, JSON.stringify(clean.findings.filter((f) => f.severity === "error")));
  writeFileSync(join(repo, "sim/a.gd"), 'extends Node\nconst B = preload("res://sim/b.gd")\n');
  writeFileSync(join(repo, "sim/b.gd"), 'extends Node\nconst A = preload("res://sim/a.gd")\nconst X = preload("res://sim/missing_thing.gd")\n');
  writeFileSync(join(repo, ".kie/scenarios/broken.json"), JSON.stringify({ scene: "res://nope.tscn" }));
  writeFileSync(join(repo, ".kie/proof/bad.json"), JSON.stringify({ name: "bad", params: { warp_speed: {} } }));
  const k = addKnowledge(repo, { kind: "mechanic", title: "Province food", body: "b", files: ["sim/province.gd"] });
  writeFileSync(join(repo, "sim/province.gd"), readFileSync(join(repo, "sim/province.gd"), "utf8") + "\n# x\n");
  const h = health(repo);
  const has = (area, re) => h.findings.some((f) => f.area === area && re.test(f.message + f.evidence));
  assert.ok(has("assets", /missing_thing/));
  assert.ok(has("dependencies", /sim\/a\.gd -> sim\/b\.gd|sim\/a\.gd/));
  assert.ok(has("config", /broken\.json/));
  assert.ok(has("config", /warp_speed/));
  assert.ok(has("memory", new RegExp(k.id)));
  assert.equal(h.status, "unhealthy");
});
