// World Observatory, Causality Engine, Digital Twin and Research Lab on the realm fixture.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { consequences, firstDivergence, why, whySeries } from "../src/world/causality.mjs";
import { anomalies, entityAt, events, flows, loadTrace, series, summary } from "../src/world/trace.mjs";
import { runScenario } from "../src/sim/sim.mjs";
import { createSnapshot, loadAdapter, runFromSnapshot, validateParams } from "../src/twin/twin.mjs";
import { runExperiment } from "../src/lab/lab.mjs";
import { paired, tPValue } from "../src/lab/stats.mjs";
import { fixtureRepo, godotBinary, mcpClient } from "./helpers/util.mjs";

const godot = godotBinary();
const skip = godot ? false : "no KIE Godot build on this machine (set KIE_GODOT)";
let repo;
let famine; // a trace with droughts, starvation, riots and crises

before(async () => {
  if (skip) return;
  repo = fixtureRepo("strategy_sim");
  writeFileSync(join(repo, ".kie/scenarios/famine.json"), JSON.stringify({ name: "famine", scene: "res://sim/realm/realm_runner.tscn", frames: 720, seeds: [7, 8], params: { granary: [false], drought_chance: [0.006] }, determinism: true, world: { sample: 30, all_runs: true } }));
  famine = await runScenario(repo, "famine", { godot });
});

test("statistics: t-test p-values and paired comparison", () => {
  assert.ok(Math.abs(tPValue(2.228, 10) - 0.05) < 0.002);
  assert.ok(Math.abs(tPValue(0, 5) - 1) < 1e-9);
  const r = paired([10, 12, 11, 13, 12], [8, 9, 9, 10, 9]);
  assert.ok(r.mean_diff < 0 && r.p_value < 0.01 && r.ci95[1] < 0);
});

test("world trace: complete, deterministic, queryable", { skip, timeout: 300000 }, () => {
  assert.equal(famine.ok, true, JSON.stringify(famine.groups[0].errors));
  assert.equal(famine.determinism.deterministic, true, "recording the world does not break determinism");
  assert.equal(famine.world_traces.length, 2);
  const t = loadTrace(famine.world_traces[0]);
  const s = summary(t);
  assert.equal(s.complete, true);
  assert.equal(s.dropped, 0);
  assert.equal(s.ticks[1], 720);
  for (const k of ["drought", "food_shortage", "starvation", "transfer"]) assert.ok(s.by_type[k] > 0, k);
  assert.equal(series(t, "population").points.length, 720);
  assert.equal(series(t, "population", { bucket: 30 }).points.length, 24);
  assert.ok(flows(t, { resource: "food" }).total_amount > 0);
  const e = entityAt(t, "p0", 400);
  assert.equal(e.snapshot_tick, 390);
  assert.ok(typeof e.fields.population === "number");
  assert.equal(anomalies(t, "population").evidence, "statistical");
  assert.ok(events(t, { type: "starvation", limit: 3 }).events.length <= 3);
});

test("causality: a crisis or starvation traces back to recorded root causes", { skip, timeout: 60000 }, () => {
  const t = loadTrace(famine.world_traces[0]);
  const target = events(t, { type: "crisis" }).total ? { type: "crisis" } : { type: "starvation" };
  const w = why(t, target);
  assert.equal(w.found, true);
  assert.equal(w.evidence, "recorded");
  assert.ok(w.ancestors >= 2);
  assert.ok(w.root_causes.some((r) => r.type === "drought"), JSON.stringify(w.root_causes));
  assert.equal(w.chain[0].type, "drought");
  assert.equal(w.chain[w.chain.length - 1].type, target.type);
  // Every edge is a recorded parent link.
  for (const [p, c] of w.edges) assert.ok(t.events.get(c).parents.includes(p));
  const drought = events(t, { type: "drought" }).events[0];
  assert.ok(consequences(t, drought.id).descendants >= 0);
  const ws = whySeries(t, "population", { bucket: 30 });
  assert.equal(ws.recorded.evidence, "recorded");
  assert.equal(ws.statistical.evidence, "statistical");
  assert.match(ws.statistical.note, /not evidence of cause/);
});

test("divergence: identical traces agree; different seeds diverge at a named record", { skip }, () => {
  const a = loadTrace(famine.world_traces[0]);
  assert.equal(firstDivergence(a, loadTrace(famine.world_traces[0])).diverged, false);
  const d = firstDivergence(a, loadTrace(famine.world_traces[1]));
  assert.equal(d.diverged, true);
  assert.ok(typeof d.tick === "number");
});

test("digital twin: snapshot continuation is exact; branches are isolated; params validated", { skip, timeout: 300000 }, async () => {
  const straight = await runScenario(repo, { name: "straight", scene: "res://sim/realm/realm_runner.tscn", frames: 720, seeds: [5], params: { drought_chance: [0.006] } }, { godot });
  const snap = await createSnapshot(repo, { seed: 5, params: { drought_chance: 0.006 }, at: 360, godot });
  const cont = await runFromSnapshot(repo, { snapshot: snap.snapshot, ticks: 360, seeds: [5], godot });
  const raw = (r) => JSON.parse(readFileSync(r.result_file, "utf8")).raw_runs[0].states;
  assert.deepEqual(raw(cont), raw(straight).filter((s) => Number(s.split(":")[0]) > 360));
  const branch = await runFromSnapshot(repo, { snapshot: snap.snapshot, ticks: 120, seeds: [1, 2], params: { tax_rate: [0.15, 0.45] }, godot });
  assert.equal(branch.groups.length, 2);
  assert.ok(branch.groups[1].metrics.treasury.mean > branch.groups[0].metrics.treasury.mean);
  assert.throws(() => validateParams(loadAdapter(repo), { tax_rate: 9 }), /above/);
  assert.throws(() => validateParams(loadAdapter(repo), { evil: 1 }), /unknown parameter/);
});

test("research lab: verdicts with statistics, and budgets are enforced", { skip, timeout: 300000 }, async () => {
  const r = await runExperiment(repo, "tax-and-stability", { godot, jobs: 2 });
  assert.equal(r.overall, "supported in every condition");
  assert.ok(r.conditions[0].stats.p_value < 0.05);
  assert.ok(readFileSync(join(r.report_dir, "report.md"), "utf8").includes("supported"));
  const small = JSON.parse(readFileSync(join(repo, ".kie/experiments/granary-vs-famine.json"), "utf8"));
  small.seeds = [1, 2];
  small.budget = { max_runs: 4 };
  const b = await runExperiment(repo, small, { godot });
  assert.equal(b.budget.runs_done, 4, "stops at the run budget");
  assert.match(b.budget.stopped, /max_runs/);
  assert.match(b.overall, /budget/);
});

test("MCP kie_why and kie_world answer from a trace", { skip, timeout: 60000 }, async () => {
  const c = mcpClient(repo);
  try {
    await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
    const w = JSON.parse((await c.call("kie_why", { trace: famine.world_traces[0], type: "starvation" })).text);
    assert.equal(w.evidence, "recorded");
    const s = JSON.parse((await c.call("kie_world", { trace: famine.world_traces[0], op: "summary" })).text);
    assert.equal(s.complete, true);
  } finally {
    c.close();
  }
});
