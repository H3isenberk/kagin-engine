// KIE Adaptive Simulation Kernel, FIRST VERSION, kept unchanged as the "before" reference for
// `kie adaptive bench --compare`. Do not use it for new work: see kernel.mjs and docs/SIMULATION.md
// for the two biases it has (floored birth/death accumulators, one food pool per district).
//
// A synthetic world of districts -> households -> people. Each district runs at one of three
// levels of detail:
//   "entity"    every household and person is simulated (stochastic, per person).
//   "household" each household is advanced with expected values (no per-person draws);
//               food stays with the household, so local shortages are still represented.
//   "aggregate" the district's totals are advanced with expected values every `agg_every`
//               ticks; households and people keep their identities but are not simulated.
// A scheduler picks the districts near a moving focus (a camera, the player) for entity
// detail, within a budget of simulated people per tick. Switching level aggregates or
// disaggregates the district; both directions conserve food, wealth and population exactly
// and keep every person's id. Drought events come from a per-district stream, so they are
// the same at every level of detail, and the approximation error can be measured.
//
// Institutions, cities and regions as separate levels are NOT implemented.
import { prng } from "../proof/proof.mjs";

const DEF = { districts: 32, households: 40, yield: 1.25, drought_chance: 0.04, drought_factor: 0.3, starve: 0.25, birth_rate: 0.0015, spoilage: 0.01, price: 2, agg_every: 4, focus_radius: 2, household_radius: 6, focus_every: 25, budget_people: Infinity };

/** Build a world deterministically from a seed. */
export function createWorld(cfg = {}) {
  const c = { ...DEF, ...cfg };
  const rng = prng(c.seed ?? 1);
  let nextId = 1;
  const districts = [];
  for (let d = 0; d < c.districts; d++) {
    const households = [];
    for (let h = 0; h < c.households; h++) {
      const n = 2 + Math.floor(rng() * 5);
      const members = Array.from({ length: n }, () => ({ id: nextId++, skill: 0.5 + rng() }));
      households.push({ id: `${d}.${h}`, members, food: 6 * n, wealth: 10 });
    }
    districts.push({ index: d, level: "entity", households, agg: null, rng: prng((c.seed ?? 1) * 1000003 + d), drought: prng((c.seed ?? 1) * 7919 + d * 31 + 1), acc: { deaths: 0, births: 0 } });
  }
  const w = { cfg: c, tick: 0, nextId, districts, ledger: { food: { nature: 0, eaten: 0, sold: 0, spoiled: 0 }, wealth: { market: 0 }, population: { births: 0, deaths: 0 } }, transitions: 0, work: 0 };
  w.initial = totals(w);
  return w;
}

/** Food, wealth, population and person ids across the world, whatever each district's level. */
export function totals(w) {
  let food = 0, wealth = 0, population = 0;
  for (const d of w.districts) {
    if (d.level === "aggregate") { food += d.agg.food; wealth += d.agg.wealth; }
    for (const h of d.households) { if (d.level !== "aggregate") { food += h.food; wealth += h.wealth; } population += h.members.length; }
  }
  return { food, wealth, population };
}

export function personIds(w) {
  const ids = [];
  for (const d of w.districts) for (const h of d.households) for (const m of h.members) ids.push(m.id);
  return ids;
}

// ---------- level transitions ----------

/** Entity -> aggregate: pool food and wealth, remember each household's share. */
export function aggregate(w, d) {
  if (d.level === "aggregate") return;
  const food = d.households.reduce((s, h) => s + h.food, 0), wealth = d.households.reduce((s, h) => s + h.wealth, 0);
  d.agg = {
    food, wealth,
    foodShare: d.households.map((h) => (food > 0 ? h.food / food : 1 / d.households.length)),
    wealthShare: d.households.map((h) => (wealth > 0 ? h.wealth / wealth : 1 / d.households.length)),
    skill: d.households.reduce((s, h) => s + h.members.reduce((a, m) => a + m.skill, 0), 0),
    pending: 0,
  };
  for (const h of d.households) { h.food = 0; h.wealth = 0; }
  d.level = "aggregate";
}

/** Split `total` by shares so the parts sum to exactly `total` (the last part takes the rounding rest). */
function split(total, shares) {
  const parts = shares.map((s) => total * s);
  const rest = total - parts.slice(0, -1).reduce((a, b) => a + b, 0);
  parts[parts.length - 1] = rest;
  return parts;
}

/** Aggregate -> entity: hand food and wealth back by the remembered shares. */
export function disaggregate(w, d) {
  if (d.level !== "aggregate") return;
  const f = split(d.agg.food, d.agg.foodShare), g = split(d.agg.wealth, d.agg.wealthShare);
  d.households.forEach((h, i) => { h.food = f[i]; h.wealth = g[i]; });
  d.agg = null;
  d.level = "entity";
}

// ---------- dynamics ----------

function droughtFactor(w, d) { return d.drought() < w.cfg.drought_chance ? w.cfg.drought_factor : 1; }

function stepEntity(w, d, df) {
  const c = w.cfg, r = d.rng, L = w.ledger;
  for (const h of d.households) {
    const n = h.members.length;
    if (!n) continue;
    let prod = 0;
    for (const m of h.members) prod += m.skill * c.yield * df * (0.8 + 0.4 * r());
    h.food += prod; L.food.nature += prod;
    const eat = Math.min(h.food, n);
    h.food -= eat; L.food.eaten += eat;
    const short = n - eat;
    w.work += n;
    if (short > 1e-12) {
      const p = c.starve * short / n;
      const before = h.members.length;
      h.members = h.members.filter(() => r() >= p);
      L.population.deaths += before - h.members.length;
    } else {
      if (h.food > 3 * n) {
        const sell = (h.food - 3 * n) * 0.5;
        h.food -= sell; L.food.sold += sell;
        h.wealth += sell * c.price; L.wealth.market += sell * c.price;
      }
      if (r() < c.birth_rate * n) { h.members.push({ id: w.nextId++, skill: 0.5 + r() }); L.population.births++; }
    }
    const sp = h.food * c.spoilage;
    h.food -= sp; L.food.spoiled += sp;
  }
}

/** Household level: expected production, sharing only inside the household, whole-person deaths and births. */
function stepHousehold(w, d, df) {
  const c = w.cfg, r = d.rng, L = w.ledger;
  for (const h of d.households) {
    const n = h.members.length;
    if (!n) continue;
    h.acc ??= { deaths: 0, births: 0 };
    let skill = 0;
    for (const m of h.members) skill += m.skill;
    const prod = skill * c.yield * df;
    h.food += prod; L.food.nature += prod;
    const eat = Math.min(h.food, n);
    h.food -= eat; L.food.eaten += eat;
    const short = n - eat;
    w.work += 1;
    if (short > 1e-12) h.acc.deaths += c.starve * short;
    else {
      if (h.food > 3 * n) {
        const sell = (h.food - 3 * n) * 0.5;
        h.food -= sell; L.food.sold += sell;
        h.wealth += sell * c.price; L.wealth.market += sell * c.price;
      }
      h.acc.births += c.birth_rate * n;
    }
    while (h.acc.deaths >= 1 && h.members.length) { h.members.splice(Math.floor(r() * h.members.length), 1); h.acc.deaths -= 1; L.population.deaths++; }
    if (!h.members.length) h.acc.deaths = 0;
    while (h.acc.births >= 1) { h.members.push({ id: w.nextId++, skill: 0.5 + r() }); h.acc.births -= 1; L.population.births++; }
    const sp = h.food * c.spoilage;
    h.food -= sp; L.food.spoiled += sp;
  }
}

/** Expected-value update of an aggregated district for `dt` ticks (drought drawn every tick). */
function stepAggregate(w, d, dfs) {
  const c = w.cfg, a = d.agg, L = w.ledger, r = d.rng;
  let pop = d.households.reduce((s, h) => s + h.members.length, 0);
  for (const df of dfs) {
    if (!pop) break;
    const prod = a.skill * c.yield * df; // mean of (0.8 + 0.4u) is 1
    a.food += prod; L.food.nature += prod;
    const eat = Math.min(a.food, pop);
    a.food -= eat; L.food.eaten += eat;
    const short = pop - eat;
    w.work += 1;
    if (short > 1e-12) d.acc.deaths += c.starve * short;
    else {
      if (a.food > 3 * pop) {
        const sell = (a.food - 3 * pop) * 0.5;
        a.food -= sell; L.food.sold += sell;
        a.wealth += sell * c.price; L.wealth.market += sell * c.price;
      }
      d.acc.births += c.birth_rate * pop;
    }
    const sp = a.food * c.spoilage;
    a.food -= sp; L.food.spoiled += sp;
  }
  // Whole people only: apply accumulated expected deaths and births, with stable identities.
  while (d.acc.deaths >= 1 && pop > 0) {
    const alive = d.households.filter((h) => h.members.length);
    const h = alive[Math.floor(r() * alive.length)];
    const [dead] = h.members.splice(Math.floor(r() * h.members.length), 1);
    a.skill -= dead.skill; d.acc.deaths -= 1; pop--; L.population.deaths++;
  }
  while (d.acc.births >= 1) {
    const h = d.households[Math.floor(r() * d.households.length)];
    const m = { id: w.nextId++, skill: 0.5 + r() };
    h.members.push(m); a.skill += m.skill; d.acc.births -= 1; pop++; L.population.births++;
  }
}

/**
 * Level per district: entity near the focus (ring distance <= focus_radius, within the people
 * budget), household within household_radius, aggregate beyond.
 */
export function schedule(w) {
  const c = w.cfg, n = w.districts.length;
  const focus = Math.floor(w.tick / c.focus_every) % n;
  const byDist = w.districts.map((d) => ({ d, dist: Math.min(Math.abs(d.index - focus), n - Math.abs(d.index - focus)) })).sort((a, b) => a.dist - b.dist || a.d.index - b.d.index);
  const want = new Map();
  let people = 0;
  for (const { d, dist } of byDist) {
    let level = dist <= c.focus_radius ? "entity" : dist <= c.household_radius ? "household" : "aggregate";
    if (level === "entity") {
      const p = d.households.reduce((s, h) => s + h.members.length, 0);
      if (people + p > c.budget_people && people > 0) level = "household";
      else people += p;
    }
    want.set(d.index, level);
  }
  return want;
}

/**
 * Advance one tick. mode: "entity", "household" or "aggregate" (every district at that level),
 * or "adaptive" (the scheduler decides per district).
 */
export function tick(w, mode = "adaptive") {
  w.tick++;
  const want = mode === "adaptive" ? schedule(w) : null;
  for (const d of w.districts) {
    const target = want ? want.get(d.index) : mode;
    if (target !== "aggregate" && d.level === "aggregate") { flushAggregate(w, d); disaggregate(w, d); }
    if (target === "aggregate" && d.level !== "aggregate") aggregate(w, d);
    if (target !== d.level) { d.level = target; w.transitions++; }
    const df = droughtFactor(w, d);
    if (d.level === "entity") stepEntity(w, d, df);
    else if (d.level === "household") stepHousehold(w, d, df);
    else {
      (d.pendingDf ??= []).push(df);
      if (d.pendingDf.length >= w.cfg.agg_every) flushAggregate(w, d);
    }
  }
}

function flushAggregate(w, d) {
  if (d.pendingDf?.length) { stepAggregate(w, d, d.pendingDf); d.pendingDf = []; }
}

/** Bring every aggregated district up to date (before measuring). */
export function settle(w) { for (const d of w.districts) if (d.level === "aggregate") flushAggregate(w, d); }

/** Conservation of food, wealth and population against the ledger; exact up to float rounding. */
export function checkConservation(w) {
  settle(w);
  const t = totals(w), i = w.initial, L = w.ledger;
  const expFood = i.food + L.food.nature - L.food.eaten - L.food.sold - L.food.spoiled;
  const expWealth = i.wealth + L.wealth.market;
  const expPop = i.population + L.population.births - L.population.deaths;
  const rel = (a, b, gross) => Math.abs(a - b) / Math.max(1, gross);
  const ids = personIds(w);
  return {
    food: rel(t.food, expFood, i.food + L.food.nature) < 1e-9,
    wealth: rel(t.wealth, expWealth, i.wealth + L.wealth.market) < 1e-9,
    population: t.population === expPop,
    ids_unique: new Set(ids).size === ids.length,
    totals: t,
  };
}

/** Run a world for `ticks` ticks in one mode; returns totals, timing and work done. */
export function simulate(cfg, ticks, mode) {
  const w = createWorld(cfg);
  const t0 = performance.now();
  for (let t = 0; t < ticks; t++) tick(w, mode);
  settle(w);
  const ms = performance.now() - t0;
  return { mode, totals: totals(w), conservation: checkConservation(w), ms_per_tick: ms / ticks, work_units_per_tick: w.work / ticks, transitions: w.transitions };
}

/**
 * Benchmark: entity vs adaptive vs aggregate on the same worlds and seeds. Error is the
 * difference of each mode's mean totals from the entity mode's mean, also expressed in
 * units of the entity mode's own seed-to-seed spread (|error| / sd).
 */
export function benchmark(cfg = {}, { ticks = 400, seeds = [1, 2, 3, 4, 5] } = {}) {
  const modes = ["entity", "adaptive", "household", "aggregate"];
  const runs = Object.fromEntries(modes.map((m) => [m, seeds.map((s) => simulate({ ...cfg, seed: s }, ticks, m))]));
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const sd = (a) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1)); };
  const ref = {};
  for (const k of ["food", "wealth", "population"]) { const v = runs.entity.map((r) => r.totals[k]); ref[k] = { mean: mean(v), sd: sd(v) }; }
  const rows = modes.map((m) => {
    const R = runs[m];
    const err = {};
    for (const k of ["food", "wealth", "population"]) {
      const mm = mean(R.map((r) => r.totals[k]));
      err[k] = { mean: +mm.toFixed(2), rel_error: +((mm - ref[k].mean) / (Math.abs(ref[k].mean) || 1)).toFixed(4), in_sd: ref[k].sd ? +(Math.abs(mm - ref[k].mean) / ref[k].sd).toFixed(2) : null };
    }
    return {
      mode: m, ms_per_tick: +mean(R.map((r) => r.ms_per_tick)).toFixed(3), work_units_per_tick: +mean(R.map((r) => r.work_units_per_tick)).toFixed(1),
      transitions: mean(R.map((r) => r.transitions)), conserved: R.every((r) => r.conservation.food && r.conservation.wealth && r.conservation.population && r.conservation.ids_unique), totals: err,
    };
  });
  return { config: { ...DEF, ...cfg, seed: undefined }, ticks, seeds, modes: rows, reference_sd: Object.fromEntries(Object.entries(ref).map(([k, v]) => [k, +v.sd.toFixed(2)])) };
}
