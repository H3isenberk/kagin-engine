// Adaptive Simulation Kernel: conservation and determinism are exact requirements; accuracy
// is measured against full entity detail and against the first kernel version.
import test from "node:test";
import assert from "node:assert/strict";
import { aggregate, benchmark, checkConservation, COARSE_EDGES, createWorld, disaggregate, personIds, scaleBenchmark, simulate, tick, totals } from "../src/adaptive/kernel.mjs";
import { prng } from "../src/proof/proof.mjs";

const ok = (c) => c.food && c.wealth && c.population && c.ids_unique && c.cohorts_consistent;

test("level changes conserve food, wealth, people and identities", () => {
  const w = createWorld({ districts: 6, households: 10, seed: 3 });
  const ids0 = personIds(w).sort((x, y) => x - y);
  const t0 = totals(w);
  for (const d of w.districts) { aggregate(w, d); disaggregate(w, d); aggregate(w, d); }
  for (const d of w.districts) disaggregate(w, d);
  const t1 = totals(w);
  assert.ok(Math.abs(t1.food - t0.food) < 1e-9 * t0.food && Math.abs(t1.wealth - t0.wealth) < 1e-9 * t0.wealth);
  assert.equal(t1.population, t0.population);
  assert.deepEqual(personIds(w).sort((x, y) => x - y), ids0);
});

test("property: any sequence of level changes keeps the ledger exact (seeded, 40 random schedules)", () => {
  const levels = ["entity", "household", "aggregate"];
  for (let seed = 1; seed <= 40; seed++) {
    const r = prng(seed * 977);
    // Harsh worlds on purpose: frequent droughts and fast starvation empty households and cohorts.
    const w = createWorld({ districts: 3 + Math.floor(r() * 4), households: 4 + Math.floor(r() * 12), seed, drought_chance: r() * 0.5, starve: 0.1 + r() * 0.9, birth_rate: r() * 0.02, yield: 0.7 + r() * 0.8, agg_every: 1 + Math.floor(r() * 6), cohort_edges: r() < 0.3 ? COARSE_EDGES : r() < 0.5 ? "household" : undefined });
    for (let t = 0; t < 150; t++) {
      // Drive each district to a random level by hand, then tick in that mode district by district.
      w.cfg.focus_every = 1 + Math.floor(r() * 5); w.cfg.focus_radius = Math.floor(r() * 2); w.cfg.household_radius = w.cfg.focus_radius + Math.floor(r() * 2);
      tick(w, r() < 0.7 ? "adaptive" : levels[Math.floor(r() * 3)]);
      if (t % 25 === 0) { const c = checkConservation(w); assert.ok(ok(c), `seed ${seed} tick ${t}: ${JSON.stringify(c.residual)}`); }
    }
    const c = checkConservation(w);
    assert.ok(ok(c), `seed ${seed}: ${JSON.stringify(c)}`);
    assert.ok(c.totals.food >= -1e-9 && c.totals.population >= 0);
  }
});

test("every mode is deterministic for a seed, and the dynamics stream changes only the dynamics", () => {
  for (const mode of ["entity", "household", "aggregate", "adaptive"]) {
    const a = simulate({ districts: 8, seed: 5 }, 200, mode), b = simulate({ districts: 8, seed: 5 }, 200, mode);
    assert.deepEqual(a.totals, b.totals, mode);
    assert.deepEqual(a.district_population, b.district_population, mode);
  }
  const w0 = createWorld({ districts: 4, seed: 9 }), w1 = createWorld({ districts: 4, seed: 9, stream: 1 });
  assert.deepEqual(totals(w0), totals(w1));
  assert.notDeepEqual(simulate({ districts: 4, seed: 9 }, 100, "entity").totals, simulate({ districts: 4, seed: 9, stream: 1 }, 100, "entity").totals);
});

test("accuracy against full detail: within 3% for stocks, and far better than the first version", async () => {
  const b = await benchmark({ districts: 12, households: 200 }, { ticks: 300, seeds: [1, 2, 3, 4, 5, 6, 7, 8], compare: true });
  const by = Object.fromEntries(b.modes.map((m) => [m.mode, m]));
  for (const m of b.modes) { assert.ok(m.conserved, m.mode); assert.equal(m.max_residual.population, 0, m.mode); }
  for (const mode of ["household", "aggregate", "adaptive"]) {
    for (const k of ["population", "food", "wealth"]) assert.ok(Math.abs(by[mode].totals[k].rel_error) < 0.03, `${mode} ${k} ${by[mode].totals[k].rel_error}`);
    // The first version's bias is several times larger on population (this is the regression guard for the fix).
    assert.ok(Math.abs(by[`v1 ${mode}`].totals.population.rel_error) > 2 * Math.abs(by[mode].totals.population.rel_error) + 0.02, `${mode}: v1 ${by[`v1 ${mode}`].totals.population.rel_error} v2 ${by[mode].totals.population.rel_error}`);
  }
  // Births are unbiased now (the first version lost a fraction of a birth per household).
  assert.ok(Math.abs(by.household.totals.births.rel_error) < 0.03);
  assert.ok(by["v1 household"].totals.births.rel_error < -0.15);
  // The reduced levels do less work.
  assert.ok(by.aggregate.work_units_per_tick < by["entity (reference)"].work_units_per_tick / 20);
  assert.ok(by.adaptive.work_units_per_tick < by["entity (reference)"].work_units_per_tick);
});

test("scale benchmark reports every size and conserves", () => {
  const s = scaleBenchmark({ people: [1000, 4000], households: 100, ticks: 40 });
  assert.equal(s.rows.length, 6);
  for (const r of s.rows) { assert.ok(r.conserved, JSON.stringify(r)); assert.ok(r.ms_per_tick > 0); }
});
