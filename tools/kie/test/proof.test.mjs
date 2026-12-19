// Proof / Nemesis: deterministic generation, shrinking, counterexamples, conservation.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as P from "../src/proof/proof.mjs";
import { loadAdapter } from "../src/twin/twin.mjs";
import { fixtureRepo, godotBinary } from "./helpers/util.mjs";

const godot = godotBinary();
const skip = godot ? false : "no KIE Godot build on this machine (set KIE_GODOT)";

test("case generation is seeded, in range and over-samples boundaries", () => {
  const repo = fixtureRepo("strategy_sim");
  const a = loadAdapter(repo);
  const spec = { name: "t", cases: 200, seed: 3, ticks: [10, 50] };
  const c1 = P.generateCases(spec, a);
  assert.deepEqual(c1, P.generateCases(spec, a), "same seed, same cases");
  assert.notDeepEqual(c1, P.generateCases({ ...spec, seed: 4 }, a));
  for (const c of c1) {
    assert.ok(c.ticks >= 10 && c.ticks <= 50);
    for (const [k, v] of Object.entries(c.params)) {
      const s = a.params[k];
      if (s.min !== undefined) assert.ok(v >= s.min && v <= s.max, `${k}=${v}`);
      if (s.type === "integer") assert.ok(Number.isInteger(v));
    }
  }
  assert.ok(c1.filter((c) => c.params.tax_rate === 0 || c.params.tax_rate === 0.6).length >= 30, "boundaries are frequent");
  const corners = P.generateCases({ ...spec, strategy: "corners" }, a);
  assert.ok(corners.every((c) => c.params.tax_rate === 0 || c.params.tax_rate === 0.6));
  assert.throws(() => P.validateSpec({ name: "x", properties: [{ metric: "m", op: "=~", value: 1 }] }, a), /property/);
  assert.throws(() => P.validateSpec({ name: "../x" }, a), /name/);
  assert.throws(() => P.validateSpec({ name: "x", params: { evil: {} } }, a), /unknown parameter/);
  assert.throws(() => P.loadSpec(repo, "../../etc/passwd"), /Bad spec name/);
});

test("shrinking finds the smallest failing length and parameter values", async () => {
  // Fails when ticks >= 37 and tax_rate >= 0.21 (other params irrelevant).
  const fails = async (c) => c.ticks >= 37 && (c.params.tax_rate ?? 0) >= 0.21;
  const adapter = { params: { tax_rate: { type: "number", min: 0, max: 0.6 }, granary: { type: "boolean" }, provinces: { type: "integer", min: 2, max: 4096 } } };
  const m = await P.shrink({ seed: 1, ticks: 500, params: { tax_rate: 0.55, granary: true, provinces: 900 } }, fails, adapter);
  assert.equal(m.ticks, 37);
  assert.deepEqual(Object.keys(m.params), ["tax_rate"], "irrelevant parameters dropped");
  assert.ok(m.params.tax_rate >= 0.21 && m.params.tax_rate < 0.23, `tax ${m.params.tax_rate}`);
});

test("a violated property gives a shrunk, reproducible counterexample scenario", { skip, timeout: 600000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const spec = { name: "no-riots", cases: 6, seed: 2, ticks: [300, 600], params: { drought_chance: { min: 0.05, max: 0.1 }, tax_rate: { min: 0.4, max: 0.6 } }, properties: [{ metric: "riots", op: "==", value: 0, name: "no riots ever" }], budget: { max_runs: 80, max_seconds: 300 }, jobs: 2 };
  const r = await P.runProof(repo, spec, { godot });
  assert.ok(r.failed > 0);
  const c = r.counterexamples[0];
  assert.ok(c.minimal.ticks < c.original.ticks, "shorter reproduction");
  assert.equal(c.reproducible, true);
  const sc = JSON.parse(readFileSync(join(repo, c.scenario), "utf8"));
  assert.deepEqual(sc.seeds, [c.minimal.seed]);
  assert.ok(existsSync(join(repo, ".kie/proof/no-riots-report.json")));
});

test("realm conservation spec and nemesis corners pass (bounded)", { skip, timeout: 600000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const spec = P.loadSpec(repo, "realm-conservation");
  spec.cases = 10;
  const r = await P.runProof(repo, spec, { godot });
  assert.equal(r.failed, 0, JSON.stringify(r.counterexamples));
  assert.match(r.verdict, /evidence, not proof/);
  const n = await P.runProof(repo, P.nemesisSpec({ cases: 8, ticks: [360, 360] }), { godot });
  assert.equal(n.failed, 0, JSON.stringify(n.counterexamples));
  // Budget is respected.
  const b = await P.runProof(repo, { ...spec, name: "budget", cases: 50, budget: { max_runs: 5 } }, { godot });
  assert.ok(b.runs_total <= 5 && b.budget_exhausted);
});
