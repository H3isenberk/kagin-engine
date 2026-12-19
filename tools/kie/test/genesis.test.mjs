// Genesis (mechanic DSL), Gameplay Cartographer, Multiverse and the Adaptive Simulation Kernel.
// Pure Node: no Godot build needed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileExpr } from "../src/genesis/expr.mjs";
import { compileModel, dependencies, diffModels, renderDocs, run, runTests } from "../src/genesis/genesis.mjs";
import { explore } from "../src/cartographer/cartographer.mjs";
import { planScenarios, runMultiverse } from "../src/multiverse/multiverse.mjs";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const food = () => JSON.parse(readFileSync(join(root, "tests/fixtures/strategy_sim/.kie/genesis/food-economy.json"), "utf8"));

test("expressions: precedence, functions, safe division, no access outside the environment", () => {
  const e = (s, env = {}) => compileExpr(s).fn(env, () => 0.25);
  assert.equal(e("1 + 2 * 3"), 7);
  assert.equal(e("(1 + 2) * 3"), 9);
  assert.equal(e("-2 * 3 + 10 % 4"), -4);
  assert.equal(e("a > 1 && !(b == 2) ? 10 : 20", { a: 2, b: 3 }), 10);
  assert.equal(e("clamp(x, 0, 1) + min(3, 4, 1) + floor(2.7)", { x: 5 }), 4);
  assert.equal(e("5 / 0"), 0);
  assert.equal(e("rand()"), 0.25);
  assert.throws(() => e("constructor", {}), /unknown name/);
  assert.throws(() => compileExpr("process.exit(1)"), /unexpected character/);
  assert.throws(() => compileExpr("eval(1)"), /unknown function/);
  assert.throws(() => compileExpr("1 +"), /unexpected end/);
  assert.throws(() => compileExpr("x".repeat(2001)), /at most 2000/);
});

test("Genesis validation reports every problem with its path", () => {
  const bad = {
    genesis: 1, name: "bad", version: "1.0",
    stocks: { gold: { init: 10 } }, vars: { mood: { init: 0 } },
    mechanics: [
      { id: "mint", effects: [{ var: "gold", value: "gold + 1" }] },
      { id: "steal", transfers: [{ from: "gold", to: "silver", amount: "1" }] },
      { id: "a", after: ["b"], effects: [{ var: "mood", value: "nope + 1" }] },
      { id: "b", after: ["a"], effects: [{ var: "mood", value: "1" }] },
    ],
  };
  const err = (() => { try { compileModel(bad); } catch (e) { return e.message; } })();
  assert.match(err, /version: semantic version/);
  assert.match(err, /"gold" is a stock: stocks change only through transfers/);
  assert.match(err, /"silver" is neither a stock nor an @endpoint/);
  assert.match(err, /unknown name "nope"/);
  assert.match(err, /"after" cycle/);
});

test("Genesis runs the food economy deterministically, conserves stocks and passes its generated tests", () => {
  const c = compileModel(food());
  const a = run(c, { seed: 7, ticks: 300 }), b = run(c, { seed: 7, ticks: 300 }), d = run(c, { seed: 8, ticks: 300, params: { drought_chance: 0.3 } });
  assert.equal(a.hash, b.hash);
  assert.notEqual(a.hash, d.hash);
  assert.ok(a.conserved && d.conserved);
  for (const [k, x] of Object.entries(a.conservation)) assert.ok(x.rel_error < 1e-9, k);
  assert.ok(a.final.grain_farms >= 0 && a.final.grain_city >= 0, "a stock never goes negative");
  assert.throws(() => run(c, { params: { drought_chance: 2 } }), /outside/);
  assert.throws(() => run(c, { params: { nope: 1 } }), /unknown param/);
  const t = runTests(c);
  assert.equal(t.failed, 0, JSON.stringify(t.results.filter((r) => !r.ok)));
  assert.ok(t.passed >= 14);
  // Logistics shows up as data dependencies: transport feeds city_eats.
  const deps = dependencies(c);
  assert.ok(deps.edges.some((e) => e.from === "transport" && e.to === "city_eats" && e.via.includes("grain_city")));
  assert.match(renderDocs(c), /### transport/);
});

test("Genesis version check: removing a mechanic needs a major bump", () => {
  const a = food(), b = food();
  b.mechanics = b.mechanics.filter((m) => m.id !== "riot");
  b.version = "1.1.0";
  const d = diffModels(a, b);
  assert.equal(d.needed_bump, "major");
  assert.equal(d.version_ok, false);
  b.version = "2.0.0";
  assert.equal(diffModels(a, b).version_ok, true);
});

// A tiny game with a known map: the key opens the door; selling the key is a dead end.
const keyDoor = {
  genesis: 1, name: "key-door", version: "1.0.0",
  stocks: { keys: { init: 0 }, gold: { init: 0 } },
  vars: { door_open: { init: 0, min: 0, max: 1, integer: true }, picked: { init: 0, min: 0, max: 1, integer: true } },
  mechanics: [
    { id: "pick_key", action: true, when: "picked == 0", transfers: [{ from: "@floor", to: "keys", amount: "1" }], effects: [{ var: "picked", value: "1" }] },
    { id: "sell_key", action: true, when: "keys >= 1 && door_open == 0", transfers: [{ from: "keys", to: "@merchant", amount: "1" }, { from: "@merchant", to: "gold", amount: "5" }] },
    { id: "open_door", action: true, when: "keys >= 1", transfers: [{ from: "keys", to: "@lock", amount: "1" }], effects: [{ var: "door_open", value: "1" }] },
    { id: "magic", action: true, when: "gold >= 100", effects: [{ var: "door_open", value: "1" }] },
  ],
  goals: { escaped: "door_open == 1" },
};

test("Cartographer maps a small game completely: goal path, proven dead end, never-enabled action", () => {
  const c = compileModel(keyDoor);
  const r = explore(c, { step_ticks: 1, max_depth: 10, quantum: { keys: 1, gold: 1 } });
  assert.equal(r.complete, true);
  assert.equal(r.goals.escaped.reached, true);
  assert.equal(r.goals.escaped.depth, 2);
  assert.equal(r.goals.escaped.path, "pick_key, open_door");
  assert.ok(r.dead_ends.count >= 1, "selling the key leaves no way out");
  assert.ok(r.dead_ends.examples.some((d) => d.path.includes("sell_key")));
  assert.deepEqual(r.coverage.actions_never_enabled, ["magic"]);
  assert.equal(r.conservation_failures.length, 0);
  // Budgets are honoured and reported.
  const big = explore(compileModel(food()), { max_states: 300, max_depth: 50 });
  assert.equal(big.states, 300);
  assert.equal(big.truncated, "max_states");
  assert.equal(big.complete, false);
});

test("Multiverse: hundreds of scenarios, same results serial and parallel, sensible sensitivity", async () => {
  const m = food();
  const opts = { sweep: { transport_capacity: { from: 200, to: 1000, steps: 5 }, drought_chance: [0, 0.15, 0.3] }, seeds: [1, 2, 3, 4], policies: ["none", "random"], ticks: 200 };
  assert.equal(planScenarios(compileModel(m), opts).length, 5 * 3 * 4 * 2);
  const a = await runMultiverse(m, opts);
  const b = await runMultiverse(m, { ...opts, workers: 3 });
  assert.equal(a.scenarios, 120);
  assert.deepEqual(a.outcomes, b.outcomes);
  assert.deepEqual(a.clusters, b.clusters);
  assert.equal(a.determinism_spot_check.failed, 0);
  assert.ok(!a.anomalies.some((x) => x.kind === "conservation" || x.kind === "nondeterministic"));
  const s = a.sensitivity.find((x) => x.param === "transport_capacity" && x.metric === "population");
  assert.ok(s.spearman > 0.5, `a wider road should mean more people (rho ${s.spearman})`);
  await assert.rejects(runMultiverse(m, { ...opts, max_scenarios: 10 }), /exceed max_scenarios/);
  await assert.rejects(runMultiverse(m, { sweep: { nope: [1] } }), /unknown param/);
  await assert.rejects(runMultiverse(m, { policies: ["cheat"] }), /unknown policy/);
});
