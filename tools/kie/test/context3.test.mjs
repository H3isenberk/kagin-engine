// Context Compiler v3: uses graph, query expansion, confidence and missing-context reports.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compileContext, renderPack } from "../src/context/compiler.mjs";
import { buildGraph, buildIndex, extractRefs } from "../src/context/index.mjs";
import { fixtureRepo } from "./helpers/util.mjs";

test("references become a uses graph; ambiguous names do not make edges", () => {
  assert.deepEqual(extractRefs("var e := Economy.new()\n\ttotal_population(x)\n\tmy_func(1)\n", ["my_func"]), ["Economy", "total_population"]);
  const repo = fixtureRepo("strategy_sim");
  const { index } = buildIndex(repo);
  const g = buildGraph(index);
  const used = g.uses.get("sim/sim_runner.gd");
  assert.ok(used?.has("sim/economy.gd"), "sim_runner uses economy");
  // realm_runner imports realm.gd; names defined in both realm.gd and economy.gd must not link it to economy.gd.
  assert.ok(!g.uses.get("sim/realm/realm_runner.gd")?.has("sim/economy.gd"));
});

test("packs report confidence and what is missing", () => {
  const repo = fixtureRepo("strategy_sim");
  const good = compileContext(repo, "riots and starvation in the realm simulation", { budget: 4000, memory: false });
  assert.ok(["high", "medium", "low"].includes(good.confidence.level));
  assert.ok(good.confidence.score > 0.5, `score ${good.confidence.score}`);
  const bad = compileContext(repo, "fix `QuantumFluxRouter` in teleport_gate.gd", { budget: 4000, memory: false });
  const kinds = bad.missing_context.map((m) => m.kind);
  assert.ok(kinds.includes("undefined-identifier"));
  assert.ok(kinds.includes("file-not-found"));
  assert.ok(bad.confidence.score < good.confidence.score);
  assert.match(renderPack(bad, { withContent: false }), /Missing: undefined-identifier QuantumFluxRouter/);
  // Toggles for ablation work.
  const plain = compileContext(repo, "riots and starvation in the realm simulation", { budget: 4000, memory: false, callGraph: true, expand: false });
  assert.ok(plain.items.length > 0);
});
