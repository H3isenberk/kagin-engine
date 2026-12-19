// Forge, Zero-Copy Runtime Lab and Hardware Genome.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runForge, EXPERIMENTS } from "../src/forge/forge.mjs";
import { findCompiler, runZeroCopy } from "../src/zerocopy/zerocopy.mjs";
import { checkBudgets, measure } from "../src/hardware/genome.mjs";

test("Forge: implementations agree on identical inputs and the report is complete", () => {
  for (const name of Object.keys(EXPERIMENTS)) {
    const sizes = { pathfinding: [32, 64], spatial: [1000, 4000], entity_update: [2000, 8000], allocation: [500, 2000] }[name];
    const r = runForge(name, { sizes, reps: 2 });
    assert.equal(r.correct, true, `${name}: ${r.issues.join("; ")}`);
    assert.equal(r.rows.length, sizes.length * Object.keys(EXPERIMENTS[name].impls).length);
    for (const row of r.rows) assert.ok(row.median_ms >= 0 && row.work > 0);
  }
  // A* never expands more nodes than Dijkstra (consistent heuristic, stale entries skipped).
  const p = runForge("pathfinding", { sizes: [96], reps: 1 });
  const w = Object.fromEntries(p.rows.map((x) => [x.impl, x.work]));
  assert.ok(w.astar_manhattan <= w.dijkstra);
  // The spatial grid does far less work than brute force for the same answer.
  const s = runForge("spatial", { sizes: [8000], reps: 1 });
  const sw = Object.fromEntries(s.rows.map((x) => [x.impl, x.work]));
  assert.ok(sw.uniform_grid * 20 < sw.brute);
  assert.throws(() => runForge("nope"), /unknown experiment/);
  assert.throws(() => runForge("spatial", { sizes: [0] }), /sizes/);
});

test("Zero-Copy lab: layouts agree and the triple-buffer hand-off never tears a frame", { skip: findCompiler() ? false : "no C++ compiler", timeout: 300000 }, () => {
  const r = runZeroCopy({ entities: 200000 });
  assert.equal(r.layout.results_match, true);
  assert.equal(r.sync.results_match, true);
  assert.equal(r.handoff.torn_or_backwards, 0);
  assert.ok(r.handoff.frames_consumed > 0);
  assert.equal(r.ok, true);
  assert.throws(() => runZeroCopy({ entities: 10 }), /entities/);
});

test("Hardware Genome: quick profile has every section and budgets are judged only where measurable", async () => {
  const p = await measure({ quick: true });
  assert.equal(p.schema, "kie-hardware/1");
  assert.ok(p.cpu.int_mops_single_thread > 0 && p.memory.copy_gb_per_s > 0);
  assert.ok(p.cpu.thread_scaling.length >= 1);
  assert.ok(p.simulation.genesis_food_economy_us_per_tick > 0);
  const b = checkBudgets(p, { sim_tick_us: 1e9, frame_ms: 16 });
  assert.equal(b.results.find((x) => x.budget === "sim_tick_us").ok, true);
  assert.equal(b.results.find((x) => x.budget === "frame_ms").ok, null);
});
