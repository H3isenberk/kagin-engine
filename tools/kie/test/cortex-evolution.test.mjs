// Cortex (local preparation) and Evolution (policy advice from history).
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { classifyLog, classifyTask, localRoute, prepareTask } from "../src/cortex/cortex.mjs";
import { analyse, recommend, setOverride, wilsonLower } from "../src/evolution/evolution.mjs";
import { fixtureRepo } from "./helpers/util.mjs";

test("task classification and local routing are deterministic rules", () => {
  assert.equal(classifyTask("fix the crash when food goes negative").class, "bugfix");
  assert.equal(classifyTask("the realm tick is slow, optimize it").class, "performance");
  assert.equal(classifyTask("rename total_food").class, "refactor");
  assert.equal(classifyTask("hello").class, "general");
  assert.deepEqual(localRoute("run simulation realm"), { tool: "kie sim run", args: ["realm"] });
  assert.equal(localRoute("check project health").tool, "kie health");
  assert.equal(localRoute("make the granary smarter"), null);
  const log = "SCRIPT ERROR: Invalid access to property or key 'x' on a base object of type 'Nil'.\n   at: f (res://a.gd:3)\nSCRIPT ERROR: Invalid access to property or key 'y' on a base object of type 'Nil'.\n   at: f (res://a.gd:3)\n";
  assert.deepEqual(classifyLog(log), { distinct: 1, occurrences: 2, kinds: { "null-access": 2 } });
});

test("prepare gives a compact brief with context, tests, rules and advice", () => {
  const repo = fixtureRepo("strategy_sim");
  const b = prepareTask(repo, "fix unrest rising too fast with taxes in the economy");
  assert.equal(b.class, "bugfix");
  assert.equal(b.needs_model, true);
  assert.ok(b.context.files.some((f) => f.path === "sim/province.gd" || f.path === "sim/economy.gd"));
  assert.ok(b.tests.some((t) => t.test === "tests/test_economy.gd"));
  assert.ok(b.rules.length > 0);
  assert.match(b.advice.context_budget.basis, /insufficient data/);
  assert.ok(b.brief_tokens_estimated < b.context.used_tokens_estimated, "the brief is smaller than the pack it points to");
  assert.equal(prepareTask(repo, "run simulation realm").needs_model, false);
});

test("evolution recommends only with enough evidence, cautiously, and respects overrides", () => {
  const repo = fixtureRepo("strategy_sim");
  mkdirSync(join(repo, ".kie"), { recursive: true });
  const h = join(repo, ".kie/history.jsonl");
  const ev = (o) => appendFileSync(h, JSON.stringify({ time: new Date().toISOString(), kind: "task", task: "t", ...o }) + "\n");
  for (let i = 0; i < 4; i++) ev({ status: "done", class: "bugfix", context_budget: 12000, rounds: 1, skills: ["godot-debugging"] });
  for (let i = 0; i < 4; i++) ev({ status: i ? "failed" : "done", class: "bugfix", context_budget: 4000, rounds: 3, failed_gate: "tests", reason: "gates failed 3 times" });
  ev({ status: "done", class: "feature", context_budget: 2000 });
  const a = analyse(repo);
  assert.equal(a.classes.bugfix.n, 8);
  assert.equal(a.repeated_failures[0].count, 3);
  const r = recommend(repo, { class: "bugfix" });
  assert.equal(r.context_budget.value, 12000);
  assert.match(r.context_budget.basis, /100% success over 4 tasks/);
  assert.equal(r.skill.value, "godot-debugging");
  assert.match(r.testing.value, /related tests/);
  assert.match(recommend(repo, { class: "feature" }).context_budget.basis, /insufficient data/);
  setOverride(repo, "bugfix", "context_budget", 6000);
  assert.equal(recommend(repo, { class: "bugfix" }).context_budget.value, 6000);
  assert.throws(() => setOverride(repo, "bugfix", "security_policy", "off"), /key must be/);
  assert.ok(wilsonLower(4, 4) < 1 && wilsonLower(4, 4) > 0.5);
});
