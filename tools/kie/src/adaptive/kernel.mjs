// KIE Adaptive Simulation Kernel, second version (experimental, optional).
//
// A synthetic world of districts -> households -> people. Each district runs at one of three
// levels of detail:
//   "entity"    every household and person is simulated (stochastic, per person). Reference.
//   "household" one production draw per household, moment-matched to the sum of its members'
//               draws (same mean and variance); deaths and births are sampled, not accumulated.
//   "aggregate" households are grouped into cohorts by their long-run food balance per person
//               (yield x skill / people). Each cohort is one pool advanced with expected values;
//               whole deaths and births come from unbiased stochastic rounding, and a household
//               whose balance class changes after a death or birth moves to the matching cohort.
//
// Why cohorts: the dynamics are piecewise linear (eat min(food, people); sell above a reserve;
// starve below zero). Pooling is exact while every pooled household is in the same linear regime
// and wrong when regimes mix, because a surplus household's food then feeds a starving one.
// The first version (kernel_v1_reference.mjs) used one pool per district and floored
// accumulators; both biases are measured in docs/SIMULATION.md.
//
// A scheduler picks the districts near a moving focus for entity detail, within a budget of
// simulated people per tick. Level changes conserve food, wealth and population exactly (up to
// float rounding for food and wealth) and keep every person's id. Drought events come from a
// per-district stream, so they are identical at every level of detail.
//
// Institutions, cities and regions as separate levels are NOT implemented. This is a research
// model in Node, not a game's simulation core.
import { prng } from "../proof/proof.mjs";

// Cohort boundaries on q = yield * household skill / household size. q < 1: long-run deficit.
// Fine steps where households are close to break-even: there a drought empties some food
// reserves and not others, and one pool for both hides the deaths (docs/SIMULATION.md).
const EDGES = [0.6, 0.7, ...Array.from({ length: 27 }, (_, i) => +(0.8 + i * 0.01).toFixed(2)), 1.1, 1.15, 1.3];
export const COARSE_EDGES = [0.8, 0.9, 0.96, 1, 1.04, 1.15];
const DEF = { districts: 32, households: 40, yield: 1.25, drought_chance: 0.04, drought_factor: 0.3, starve: 0.25, birth_rate: 0.0015, spoilage: 0.01, price: 2, agg_every: 4, focus_radius: 2, household_radius: 6, focus_every: 25, budget_people: Infinity, cohort_edges: EDGES, household_noise: true, stream: 0 };

/** Build a world deterministically from a seed. `stream` changes only the dynamics draws (not the world or the droughts). */
export function createWorld(cfg = {}) {
  const c = { ...DEF };
  for (const [k, v] of Object.entries(cfg)) if (v !== undefined) c[k] = v;
  const rng = prng(c.seed ?? 1);
  let nextId = 1;
  const districts = [];
  for (let d = 0; d < c.districts; d++) {
    const households = [];
    for (let h = 0; h < c.households; h++) {
      const n = 2 + Math.floor(rng() * 5);
      const members = Array.from({ length: n }, () => ({ id: nextId++, skill: 0.5 + rng() }));
      households.push({ id: `${d}.${h}`, index: h, members, food: 6 * n, wealth: 10, S: undefined, S2: 0, co: null });
    }
    districts.push({ index: d, level: "entity", households, agg: null, rng: prng((c.seed ?? 1) * 1000003 + d + c.stream * 7907), drought: prng((c.seed ?? 1) * 7919 + d * 31 + 1), pendingDf: [] });
  }
  const w = { cfg: c, tick: 0, nextId, districts, ledger: { food: { nature: 0, eaten: 0, sold: 0, spoiled: 0 }, wealth: { market: 0 }, population: { births: 0, deaths: 0 } }, transitions: 0, work: 0 };
  w.initial = totals(w);
  return w;
}

/** Food, wealth, population across the world, whatever each district's level. */
export function totals(w) {
  let food = 0, wealth = 0, population = 0;
  for (const d of w.districts) {
    if (d.level === "aggregate") for (const co of d.agg.cohorts) { food += co.food; wealth += co.income; }
    for (const h of d.households) { food += h.food; wealth += h.wealth; population += h.members.length; }
  }
  return { food, wealth, population };
}

export function districtPopulations(w) { return w.districts.map((d) => d.households.reduce((s, h) => s + h.members.length, 0)); }

export function personIds(w) {
  const ids = [];
  for (const d of w.districts) for (const h of d.households) for (const m of h.members) ids.push(m.id);
  return ids;
}

function stats(h) {
  if (h.S === undefined) { let s = 0, s2 = 0; for (const m of h.members) { s += m.skill; s2 += m.skill * m.skill; } h.S = s; h.S2 = s2; }
  return h;
}

function binOf(c, h) {
  const n = h.members.length;
  if (!n) return -1;
  stats(h);
  if (c.cohort_edges === "household") return h.index; // one cohort per household: isolates pooling error in experiments
  const q = c.yield * h.S / n, e = c.cohort_edges;
  let b = 0;
  while (b < e.length && q >= e[b]) b++;
  return b;
}

// ---------- level transitions ----------

function cohortFor(d, bin) {
  let co = d.agg.byBin.get(bin);
  if (!co) { co = { bin, hh: [], N: 0, S: 0, food: 0, income: 0 }; d.agg.byBin.set(bin, co); d.agg.cohorts.push(co); d.agg.cohorts.sort((a, b) => a.bin - b.bin); }
  return co;
}

/** Entity/household -> aggregate: pool each cohort's food. Wealth stays with its household; only new income is pooled. Empty households keep their (frozen) food. */
export function aggregate(w, d) {
  if (d.level === "aggregate") return;
  d.agg = { cohorts: [], byBin: new Map() };
  for (const h of d.households) {
    const b = binOf(w.cfg, h);
    if (b < 0) { h.co = null; continue; }
    const co = cohortFor(d, b);
    co.hh.push(h); co.N += h.members.length; co.S += h.S; co.food += h.food;
    h.food = 0; h.co = co;
  }
  d.level = "aggregate";
}

/** Split `total` over `weights` so the parts sum to `total` (the last part takes the rounding rest). */
function split(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  const parts = weights.map((x) => (sum > 0 ? total * x / sum : total / weights.length));
  parts[parts.length - 1] = total - parts.slice(0, -1).reduce((a, b) => a + b, 0);
  return parts;
}

/** Aggregate -> entity: each cohort's food and income go back to its households by size. */
export function disaggregate(w, d) {
  if (d.level !== "aggregate") return;
  for (const co of d.agg.cohorts) {
    if (!co.hh.length) continue; // an emptied cohort holds nothing (the last household out took the rest)
    const wts = co.hh.map((h) => h.members.length);
    const f = split(co.food, wts), g = split(co.income, wts);
    co.hh.forEach((h, i) => { h.food += f[i]; h.wealth += g[i]; h.co = null; });
  }
  d.agg = null;
  d.level = "entity";
}

/** After a household's size changed inside a cohort: update the pool and move the household if its class changed. */
function reclass(w, d, h, co, dS) {
  co.S += dS;
  const b = binOf(w.cfg, h);
  if (b < 0 || b === co.bin) return; // an emptied household stays listed and inherits what is left
  const n = h.members.length, last = n === co.N;
  const f = last ? co.food : co.food * n / co.N, g = last ? co.income : co.income * n / co.N;
  co.hh.splice(co.hh.indexOf(h), 1);
  co.N -= n; co.S = co.hh.length ? co.S - h.S : 0; co.food -= f; co.income -= g;
  const to = cohortFor(d, b);
  to.hh.push(h); to.N += n; to.S += h.S; to.food += f; to.income += g;
  h.co = to;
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
      if (h.members.length !== before) { L.population.deaths += before - h.members.length; h.S = undefined; }
    } else {
      if (h.food > 3 * n) {
        const sell = (h.food - 3 * n) * 0.5;
        h.food -= sell; L.food.sold += sell;
        h.wealth += sell * c.price; L.wealth.market += sell * c.price;
      }
      if (r() < c.birth_rate * n) { h.members.push({ id: w.nextId++, skill: 0.5 + r() }); L.population.births++; h.S = undefined; }
    }
    const sp = h.food * c.spoilage;
    h.food -= sp; L.food.spoiled += sp;
  }
}

const NOISE_SD = 0.4 / Math.sqrt(12); // sd of (0.8 + 0.4u)

/**
 * Household level. Production is one draw with the mean and variance of the sum of the members'
 * draws (a three-uniform bell, bounded, so production stays positive). Deaths are sampled per
 * member only in a shortage tick; births are one Bernoulli draw, as at entity level.
 */
function stepHousehold(w, d, df) {
  const c = w.cfg, r = d.rng, L = w.ledger;
  for (const h of d.households) {
    const n = h.members.length;
    if (!n) continue;
    stats(h);
    let prod = h.S * c.yield * df;
    if (c.household_noise) prod += c.yield * df * NOISE_SD * Math.sqrt(h.S2) * 2 * (r() + r() + r() - 1.5);
    h.food += prod; L.food.nature += prod;
    const eat = Math.min(h.food, n);
    h.food -= eat; L.food.eaten += eat;
    const short = n - eat;
    w.work += 1;
    if (short > 1e-12) {
      const p = c.starve * short / n;
      w.work += n;
      h.members = h.members.filter(() => r() >= p);
      if (h.members.length !== n) { L.population.deaths += n - h.members.length; h.S = undefined; }
    } else {
      if (h.food > 3 * n) {
        const sell = (h.food - 3 * n) * 0.5;
        h.food -= sell; L.food.sold += sell;
        h.wealth += sell * c.price; L.wealth.market += sell * c.price;
      }
      if (r() < c.birth_rate * n) { h.members.push({ id: w.nextId++, skill: 0.5 + r() }); L.population.births++; h.S = undefined; }
    }
    const sp = h.food * c.spoilage;
    h.food -= sp; L.food.spoiled += sp;
  }
}

/** Unbiased whole number from an expected count: floor(x), plus one with probability frac(x). */
function roundStochastic(x, r) { const k = Math.floor(x); return r() < x - k ? k + 1 : k; }

/** The household holding the k-th person of a cohort (k uniform => households weighted by size). */
function pickHousehold(co, r) {
  let k = Math.floor(r() * co.N);
  for (const h of co.hh) { k -= h.members.length; if (k < 0) return h; }
  return co.hh.findLast((h) => h.members.length);
}

/** Expected-value update of every cohort of an aggregated district, one pass per pending tick. */
function stepAggregate(w, d, dfs) {
  const c = w.cfg, L = w.ledger, r = d.rng;
  for (const df of dfs) {
    // Snapshot: a household that changes class this tick is stepped once, with its old cohort.
    for (const co of [...d.agg.cohorts]) {
      if (!co.N) continue;
      const prod = co.S * c.yield * df; // mean of (0.8 + 0.4u) is 1
      co.food += prod; L.food.nature += prod;
      const eat = Math.min(co.food, co.N);
      co.food -= eat; L.food.eaten += eat;
      const short = co.N - eat;
      w.work += 1;
      let deaths = 0, births = 0;
      if (short > 1e-12) deaths = Math.min(co.N, roundStochastic(c.starve * short, r));
      else {
        if (co.food > 3 * co.N) {
          const sell = (co.food - 3 * co.N) * 0.5;
          co.food -= sell; L.food.sold += sell;
          co.income += sell * c.price; L.wealth.market += sell * c.price;
        }
        births = roundStochastic(c.birth_rate * co.N, r);
      }
      const sp = co.food * c.spoilage;
      co.food -= sp; L.food.spoiled += sp;
      for (let i = 0; i < deaths && co.N > 0; i++) {
        const h = pickHousehold(co, r), S0 = h.S;
        h.members.splice(Math.floor(r() * h.members.length), 1);
        h.S = undefined; stats(h); co.N--; L.population.deaths++; w.work++;
        reclass(w, d, h, co, h.S - S0);
      }
      for (let i = 0; i < births && co.N > 0; i++) {
        const h = pickHousehold(co, r), S0 = h.S;
        h.members.push({ id: w.nextId++, skill: 0.5 + r() });
        h.S = undefined; stats(h); co.N++; L.population.births++; w.work++;
        reclass(w, d, h, co, h.S - S0);
      }
    }
  }
}

/**
 * Level per district: entity near the focus (ring distance <= focus_radius, within the people
 * budget), household within household_radius, aggregate beyond.
 */
export function schedule(w) {
  const c = w.cfg, n = w.districts.length;
  const focus = Math.floor(w.tick / c.focus_every) % n;
  if (w.sched?.focus === focus && c.budget_people === Infinity) return w.sched.want;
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
  w.sched = { focus, want };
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
      d.pendingDf.push(df);
      if (d.pendingDf.length >= w.cfg.agg_every) flushAggregate(w, d);
    }
  }
}

function flushAggregate(w, d) {
  if (d.pendingDf.length) { stepAggregate(w, d, d.pendingDf); d.pendingDf = []; }
}

/** Bring every aggregated district up to date (before measuring). */
export function settle(w) { for (const d of w.districts) if (d.level === "aggregate") flushAggregate(w, d); }

/** Conservation of food, wealth and population against the ledger, as residuals and pass/fail. */
export function checkConservation(w) {
  settle(w);
  const t = totals(w), i = w.initial, L = w.ledger;
  const expFood = i.food + L.food.nature - L.food.eaten - L.food.sold - L.food.spoiled;
  const expWealth = i.wealth + L.wealth.market;
  const expPop = i.population + L.population.births - L.population.deaths;
  const rel = (a, b, gross) => Math.abs(a - b) / Math.max(1, gross);
  const ids = personIds(w);
  const residual = { food: rel(t.food, expFood, i.food + L.food.nature), wealth: rel(t.wealth, expWealth, i.wealth + L.wealth.market), population: t.population - expPop };
  let cohortsConsistent = true;
  for (const d of w.districts) if (d.level === "aggregate") for (const co of d.agg.cohorts) {
    if (co.N !== co.hh.reduce((s, h) => s + h.members.length, 0)) cohortsConsistent = false;
  }
  return {
    food: residual.food < 1e-9, wealth: residual.wealth < 1e-9, population: residual.population === 0,
    ids_unique: new Set(ids).size === ids.length, cohorts_consistent: cohortsConsistent, residual, totals: t,
  };
}

/** Run a world for `ticks` ticks in one mode; returns totals, flows, timing and work done. */
export function simulate(cfg, ticks, mode, impl = { createWorld, tick, settle, totals, checkConservation }) {
  const w = impl.createWorld(cfg);
  const t0 = performance.now();
  for (let t = 0; t < ticks; t++) impl.tick(w, mode);
  impl.settle(w);
  const ms = performance.now() - t0;
  const cons = impl.checkConservation(w);
  return {
    mode, totals: impl.totals(w), flows: { births: w.ledger.population.births, deaths: w.ledger.population.deaths, sold: w.ledger.food.sold },
    district_population: w.districts.map((d) => d.households.reduce((s, h) => s + h.members.length, 0)),
    conservation: cons, ms_per_tick: ms / ticks, work_units_per_tick: w.work / ticks, transitions: w.transitions,
  };
}

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1)); };

/**
 * Benchmark: every mode against full entity detail on the same worlds, droughts and seeds.
 *
 * Reported per quantity (population, food, wealth, births, deaths):
 *   rel_error   (mode mean - entity mean) / entity mean, over the seeds
 *   ci95        half-width of the 95% interval of that error (paired by seed)
 * and per mode:
 *   district_error  mean over seeds and districts of |district population - entity's| / entity's
 *   conserved / residual  exact conservation, reported apart from the approximation error
 * `noise_floor` is the same comparison for a second entity run that differs only in its random
 * stream: errors at or below it cannot be told from chance. With `compare`, the first kernel
 * version's reduced modes are run too ("v1 ..." rows).
 */
export async function benchmark(cfg = {}, { ticks = 400, seeds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], compare = false, modes = ["adaptive", "household", "aggregate"] } = {}) {
  const run = (mode, extra = {}, impl) => seeds.map((s) => simulate({ ...cfg, ...extra, seed: s }, ticks, mode, impl));
  const ref = run("entity");
  const sets = [["entity (reference)", ref], ["entity, other random stream (noise floor)", run("entity", { stream: 1 })], ...modes.map((m) => [m, run(m)])];
  if (compare) {
    const v1 = await import("./kernel_v1_reference.mjs");
    const impl = { createWorld: v1.createWorld, tick: v1.tick, settle: v1.settle, totals: v1.totals, checkConservation: v1.checkConservation };
    for (const m of modes) sets.push([`v1 ${m}`, run(m, {}, impl)]);
  }
  const q = { population: (r) => r.totals.population, food: (r) => r.totals.food, wealth: (r) => r.totals.wealth, births: (r) => r.flows.births, deaths: (r) => r.flows.deaths };
  const rows = sets.map(([name, R]) => {
    const err = {};
    for (const [k, f] of Object.entries(q)) {
      const base = mean(ref.map(f)) || 1;
      const diffs = R.map((r, i) => (f(r) - f(ref[i])) / base);
      err[k] = { mean: +mean(R.map(f)).toFixed(2), rel_error: +mean(diffs).toFixed(4), ci95: +(1.96 * sd(diffs) / Math.sqrt(diffs.length)).toFixed(4) };
    }
    const de = [];
    R.forEach((r, i) => r.district_population.forEach((p, j) => de.push(Math.abs(p - ref[i].district_population[j]) / Math.max(1, ref[i].district_population[j]))));
    return {
      mode: name, ms_per_tick: +mean(R.map((r) => r.ms_per_tick)).toFixed(4), work_units_per_tick: +mean(R.map((r) => r.work_units_per_tick)).toFixed(1),
      transitions: mean(R.map((r) => r.transitions)), district_error: +mean(de).toFixed(4),
      conserved: R.every((r) => r.conservation.food && r.conservation.wealth && r.conservation.population && r.conservation.ids_unique),
      max_residual: { food: Math.max(...R.map((r) => r.conservation.residual?.food ?? 0)), wealth: Math.max(...R.map((r) => r.conservation.residual?.wealth ?? 0)), population: Math.max(...R.map((r) => Math.abs(r.conservation.residual?.population ?? 0))) },
      totals: err,
    };
  });
  return { config: { ...DEF, ...cfg, seed: undefined }, ticks, seeds, people: ref[0].totals.population, modes: rows };
}

/**
 * Scale benchmark: one seed per size, districts of `households` households. Reports wall time,
 * throughput and heap for full detail against the adaptive scheduler and the all-aggregate mode.
 * Timings belong to the machine that ran them.
 */
export function scaleBenchmark({ people = [1000, 10000, 50000, 100000], households = 250, ticks = 200, seed = 1, modes = ["entity", "adaptive", "aggregate"] } = {}) {
  const rows = [];
  for (const target of people) {
    const districts = Math.max(1, Math.round(target / (households * 4)));
    const cfg = { districts, households, seed };
    let ref = null;
    for (const mode of modes) {
      globalThis.gc?.();
      const heap0 = process.memoryUsage().heapUsed;
      const w = createWorld(cfg);
      const pop0 = totals(w).population;
      const t0 = performance.now();
      for (let t = 0; t < ticks; t++) tick(w, mode);
      settle(w);
      const ms = performance.now() - t0;
      const heap = process.memoryUsage().heapUsed - heap0;
      const t = totals(w), c = checkConservation(w);
      if (mode === "entity") ref = t;
      rows.push({
        people_start: pop0, districts, mode, ms_per_tick: +(ms / ticks).toFixed(4), people_ticks_per_second: Math.round(pop0 * ticks / (ms / 1000)),
        work_units_per_tick: Math.round(w.work / ticks), heap_mb: +(heap / 1048576).toFixed(1), speedup_vs_entity: null,
        population: t.population, population_error: ref ? +((t.population - ref.population) / ref.population).toFixed(4) : null,
        food_error: ref ? +((t.food - ref.food) / ref.food).toFixed(4) : null, wealth_error: ref ? +((t.wealth - ref.wealth) / ref.wealth).toFixed(4) : null,
        conserved: c.food && c.wealth && c.population && c.ids_unique,
      });
    }
    const e = rows.find((r) => r.people_start && r.districts === districts && r.mode === "entity");
    for (const r of rows) if (r.districts === districts && e) r.speedup_vs_entity = +(e.ms_per_tick / r.ms_per_tick).toFixed(1);
  }
  return { households_per_district: households, ticks, seed, note: "single seed per size: errors include seed noise; use `kie adaptive bench` for errors with confidence intervals", rows };
}
