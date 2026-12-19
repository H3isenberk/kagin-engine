// KIE Multiverse: hundreds of deterministic Genesis scenarios without any model calls.
//
// Scenarios = parameter grid x seeds x player policies. Runs in-process or across worker
// threads (bounded), then aggregates outcomes, measures sensitivity per parameter, clusters
// final states (seeded k-means on z-scores) and flags anomalies. Every scenario is
// reproducible from (model hash, params, seed, policy).
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { compileModel, run } from "../genesis/genesis.mjs";
import { prng } from "../proof/proof.mjs";

/** Built-in policies. "none", "random" (20% chance per tick of one enabled action), "always:<action>". */
export function makePolicy(name) {
  if (!name || name === "none") return null;
  if (name === "random") return (state, enabled, tick, rng) => (enabled.length && rng() < 0.2 ? [enabled[Math.floor(rng() * enabled.length)]] : []);
  const m = /^always:([a-z_][a-z0-9_]*)$/.exec(name);
  if (m) return (state, enabled) => (enabled.includes(m[1]) ? [m[1]] : []);
  throw new Error(`unknown policy "${name}": none, random or always:<action>`);
}

function levels(c, sweep) {
  const out = {};
  for (const [k, v] of Object.entries(sweep ?? {})) {
    const d = c.params[k];
    if (!d) throw new Error(`sweep: unknown param ${k}`);
    let vals;
    if (Array.isArray(v)) vals = v;
    else if (v && typeof v === "object") {
      const steps = v.steps ?? 5, from = v.from ?? d.min, to = v.to ?? d.max;
      if (!(Number.isInteger(steps) && steps >= 1 && steps <= 100)) throw new Error(`sweep.${k}.steps: integer 1..100`);
      vals = Array.from({ length: steps }, (_, i) => (steps === 1 ? from : from + ((to - from) * i) / (steps - 1)));
    } else throw new Error(`sweep.${k}: a list of values or { from, to, steps }`);
    for (const x of vals) if (!(typeof x === "number" && x >= d.min && x <= d.max)) throw new Error(`sweep.${k}: ${x} outside [${d.min}, ${d.max}]`);
    out[k] = vals;
  }
  return out;
}

/** Cartesian product of sweep levels x seeds x policies. */
export function planScenarios(c, { sweep = {}, seeds = [1, 2, 3], policies = ["none"], base = {} } = {}) {
  const L = levels(c, sweep);
  let grid = [{}];
  for (const [k, vals] of Object.entries(L)) grid = grid.flatMap((g) => vals.map((v) => ({ ...g, [k]: v })));
  const out = [];
  for (const g of grid) for (const policy of policies) { makePolicy(policy); for (const seed of seeds) out.push({ params: { ...base, ...g }, seed, policy }); }
  return out;
}

function runOne(c, sc, ticks) {
  const r = run(c, { params: sc.params, seed: sc.seed, ticks, policy: makePolicy(sc.policy), sample: ticks });
  return { ...sc, final: r.final, hash: r.hash, conserved: r.conserved, violations: r.violations.map((v) => v.id), goals: r.goals };
}

/** Run scenarios in this thread (used by workers too). */
export function runBatch(model, scenarios, ticks) {
  const c = compileModel(model);
  return scenarios.map((sc) => runOne(c, sc, ticks));
}

async function runParallel(model, scenarios, ticks, workers, deadline) {
  const chunks = Array.from({ length: workers }, () => []);
  scenarios.forEach((s, i) => chunks[i % workers].push(s));
  const url = fileURLToPath(new URL("./worker.mjs", import.meta.url));
  const parts = await Promise.all(chunks.filter((c) => c.length).map((chunk) => new Promise((resolve, reject) => {
    const w = new Worker(url, { workerData: { model, scenarios: chunk, ticks }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    const timer = setTimeout(() => { w.terminate(); reject(new Error("multiverse: time budget exceeded")); }, Math.max(1, deadline - Date.now()));
    w.once("message", (m) => { clearTimeout(timer); resolve(m); w.terminate(); });
    w.once("error", (e) => { clearTimeout(timer); reject(e); });
  })));
  // Restore the plan's order so results do not depend on worker count.
  const out = new Array(scenarios.length);
  let idx = chunks.map(() => 0);
  const flat = parts;
  scenarios.forEach((_, i) => { const w = i % workers; out[i] = flat[w][idx[w]++]; });
  return out;
}

const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
const quant = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
function ranks(a) {
  const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]);
  const r = new Array(a.length);
  for (let i = 0; i < idx.length;) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2; i = j + 1; }
  return r;
}
function spearman(x, y) {
  const rx = ranks(x), ry = ranks(y), mx = mean(rx), my = mean(ry);
  let n = 0, dx = 0, dy = 0;
  for (let i = 0; i < x.length; i++) { n += (rx[i] - mx) * (ry[i] - my); dx += (rx[i] - mx) ** 2; dy += (ry[i] - my) ** 2; }
  return dx && dy ? n / Math.sqrt(dx * dy) : 0;
}

/** Seeded k-means++ on rows (already scaled). Returns assignment and centroids. */
export function kmeans(rows, k, seed = 1, iters = 50) {
  const n = rows.length, dim = rows[0]?.length ?? 0;
  k = Math.max(1, Math.min(k, n));
  const rng = prng(seed);
  const d2 = (a, b) => a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0);
  const cent = [rows[Math.floor(rng() * n)].slice()];
  while (cent.length < k) {
    const ds = rows.map((r) => Math.min(...cent.map((c) => d2(r, c))));
    const tot = ds.reduce((s, x) => s + x, 0);
    if (tot === 0) break;
    let t = rng() * tot, i = 0;
    while (t > ds[i] && i < n - 1) t -= ds[i++];
    cent.push(rows[i].slice());
  }
  let asg = new Array(n).fill(0);
  for (let it = 0; it < iters; it++) {
    const next = rows.map((r) => { let b = 0, bd = Infinity; cent.forEach((c, j) => { const d = d2(r, c); if (d < bd) { bd = d; b = j; } }); return b; });
    const changed = next.some((v, i) => v !== asg[i]);
    asg = next;
    for (let j = 0; j < cent.length; j++) {
      const mem = rows.filter((_, i) => asg[i] === j);
      if (mem.length) for (let d = 0; d < dim; d++) cent[j][d] = mean(mem.map((m) => m[d]));
    }
    if (!changed && it > 0) break;
  }
  return { assignment: asg, k: cent.length };
}

/**
 * Run a multiverse. opts: sweep, seeds, policies, base (fixed params), ticks, metrics, clusters,
 * workers, max_scenarios (default 2000), max_seconds (default 120).
 */
export async function runMultiverse(model, opts = {}) {
  const c = compileModel(model);
  const ticks = opts.ticks ?? 240;
  const scenarios = planScenarios(c, opts);
  const maxScenarios = Math.min(opts.max_scenarios ?? 2000, 20000);
  if (scenarios.length > maxScenarios) throw new Error(`${scenarios.length} scenarios exceed max_scenarios ${maxScenarios}; narrow the sweep or raise the budget`);
  const workers = Math.max(1, Math.min(opts.workers ?? 1, availableParallelism(), 16));
  const t0 = Date.now();
  const deadline = t0 + Math.min(opts.max_seconds ?? 120, 3600) * 1000;
  const results = workers > 1 && scenarios.length >= workers * 4 ? await runParallel(model, scenarios, ticks, workers, deadline) : runBatch(model, scenarios, ticks);
  const seconds = (Date.now() - t0) / 1000;

  // Spot-check determinism: re-run a few scenarios here and compare hashes.
  const spot = [0, Math.floor(results.length / 2), results.length - 1].filter((v, i, a) => a.indexOf(v) === i && v >= 0);
  const nondeterministic = spot.filter((i) => runOne(c, scenarios[i], ticks).hash !== results[i].hash).map((i) => scenarios[i]);

  const metrics = opts.metrics ?? [...Object.keys(c.stocks), ...Object.keys(c.vars)];
  for (const m of metrics) if (!(m in c.stocks || m in c.vars)) throw new Error(`metric ${m} is not a stock or var`);
  const col = (m) => results.map((r) => r.final[m]);
  const outcomes = Object.fromEntries(metrics.map((m) => { const v = col(m); return [m, { mean: +mean(v).toFixed(4), sd: +sd(v).toFixed(4), p5: +quant(v, 0.05).toFixed(4), p50: +quant(v, 0.5).toFixed(4), p95: +quant(v, 0.95).toFixed(4) }]; }));
  const goalRates = Object.fromEntries(c.goals.map((g) => {
    const hit = results.filter((r) => r.goals[g.id] !== undefined);
    return [g.id, { kind: g.kind, rate: +(hit.length / results.length).toFixed(4), mean_tick: hit.length ? +mean(hit.map((r) => r.goals[g.id])).toFixed(1) : null }];
  }));

  // Sensitivity: Spearman rank correlation between each swept param and each metric, plus the
  // spread of per-level means as a share of the metric's overall spread.
  const sensitivity = [];
  for (const p of Object.keys(levels(c, opts.sweep))) {
    const x = results.map((r) => r.params[p]);
    for (const m of metrics) {
      const y = col(m), rho = spearman(x, y);
      const byLevel = {};
      results.forEach((r) => { (byLevel[r.params[p]] ??= []).push(r.final[m]); });
      const lm = Object.values(byLevel).map(mean);
      const spread = (Math.max(...lm) - Math.min(...lm)) / (Math.max(...y) - Math.min(...y) || 1);
      sensitivity.push({ param: p, metric: m, spearman: +rho.toFixed(3), level_spread: +spread.toFixed(3) });
    }
  }
  sensitivity.sort((a, b) => Math.abs(b.spearman) - Math.abs(a.spearman));

  // Clusters of final states.
  const mu = metrics.map((m) => mean(col(m))), sig = metrics.map((m) => sd(col(m)) || 1);
  const rows = results.map((r) => metrics.map((m, i) => (r.final[m] - mu[i]) / sig[i]));
  const km = kmeans(rows, opts.clusters ?? 3, opts.cluster_seed ?? 1);
  const clusters = Array.from({ length: km.k }, (_, j) => {
    const mem = results.filter((_, i) => km.assignment[i] === j);
    return {
      cluster: j, size: mem.length,
      centroid: Object.fromEntries(metrics.map((m) => [m, +mean(mem.map((r) => r.final[m])).toFixed(3)])),
      goals: Object.fromEntries(c.goals.map((g) => [g.id, +(mem.filter((r) => r.goals[g.id] !== undefined).length / (mem.length || 1)).toFixed(3)])),
      example: mem[0] ? { params: mem[0].params, seed: mem[0].seed, policy: mem[0].policy } : null,
    };
  }).filter((k) => k.size).sort((a, b) => b.size - a.size);

  const anomalies = [];
  for (const r of results) {
    if (!r.conserved) anomalies.push({ kind: "conservation", scenario: pick(r) });
    if (r.violations.length) anomalies.push({ kind: "invariant", invariants: r.violations, scenario: pick(r) });
  }
  rows.forEach((row, i) => {
    const far = row.map((z, j) => [metrics[j], z]).filter(([, z]) => Math.abs(z) > 4);
    if (far.length) anomalies.push({ kind: "outlier", metrics: far.map(([m, z]) => `${m} z=${z.toFixed(1)}`), scenario: pick(results[i]) });
  });
  for (const s of nondeterministic) anomalies.push({ kind: "nondeterministic", scenario: s });

  return {
    model: c.model.name, model_version: c.model.version, model_hash: c.hash,
    scenarios: results.length, ticks, workers, seconds: +seconds.toFixed(3),
    scenarios_per_second: +(results.length / Math.max(seconds, 1e-3)).toFixed(1),
    determinism_spot_check: { checked: spot.length, failed: nondeterministic.length },
    outcomes, goals: goalRates, sensitivity: sensitivity.slice(0, 20), clusters,
    anomalies: anomalies.slice(0, 50), anomaly_count: anomalies.length,
    results: opts.keep_results ? results : undefined,
  };
}
const pick = (r) => ({ params: r.params, seed: r.seed, policy: r.policy });

export function renderMultiverse(r) {
  const L = [`Multiverse ${r.model} v${r.model_version}: ${r.scenarios} scenarios x ${r.ticks} ticks in ${r.seconds}s (${r.scenarios_per_second}/s, ${r.workers} worker(s)); determinism spot check ${r.determinism_spot_check.checked - r.determinism_spot_check.failed}/${r.determinism_spot_check.checked}`];
  for (const [g, x] of Object.entries(r.goals)) L.push(`  goal ${g}${x.kind === "fail" ? " (failure)" : ""}: ${(x.rate * 100).toFixed(1)}% of scenarios${x.mean_tick !== null ? `, mean tick ${x.mean_tick}` : ""}`);
  L.push("  strongest parameter effects (Spearman):");
  for (const s of r.sensitivity.slice(0, 6)) L.push(`    ${s.param} -> ${s.metric}: ${s.spearman}`);
  L.push("  outcome clusters:");
  for (const k of r.clusters) L.push(`    #${k.cluster} n=${k.size}: ${Object.entries(k.centroid).slice(0, 5).map(([m, v]) => `${m}=${v}`).join(" ")}`);
  L.push(`  anomalies: ${r.anomaly_count}${r.anomalies.length ? ` (${[...new Set(r.anomalies.map((a) => a.kind))].join(", ")})` : ""}`);
  return L.join("\n");
}
