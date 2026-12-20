// KIE Proof and Nemesis: property-based testing, seeded fuzzing and adversarial corner
// exploration for simulations with a Digital Twin adapter. Each case is one headless run
// with generated parameters, seed and length; a case fails when one of the runner's checks
// fails, a property over its final metrics fails, a metric is not finite, or the run errors.
// Failures are shrunk to a minimal reproduction and written as a scenario file.
//
// Passing N cases is evidence, not proof: it says these N inputs did not break the
// properties, nothing about the inputs that were not tried.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkRunTarget, resolveGodot, requireGodot, runOnce } from "../sim/sim.mjs";
import { loadAdapter, validateParams } from "../twin/twin.mjs";
import { recordHistory } from "../knowledge/knowledge.mjs";

/** Small, fast, seedable PRNG (mulberry32). */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const OPS = { "<": (a, b) => a < b, "<=": (a, b) => a <= b, ">": (a, b) => a > b, ">=": (a, b) => a >= b, "==": (a, b) => a === b, "!=": (a, b) => a !== b };

export function validateSpec(spec, adapter) {
  const errors = [];
  if (!spec.name || !/^[\w-]{1,60}$/.test(spec.name)) errors.push("name: letters, digits, - and _ only");
  for (const p of spec.properties ?? []) {
    if (!p.metric || !OPS[p.op] || typeof p.value !== "number") errors.push(`property ${JSON.stringify(p)} needs metric, op (${Object.keys(OPS).join(" ")}) and a numeric value`);
  }
  for (const k of Object.keys(spec.params ?? {})) if (!adapter.params[k]) errors.push(`unknown parameter ${k}`);
  const [t0, t1] = spec.ticks ?? [30, 360];
  if (!(Number.isInteger(t0) && Number.isInteger(t1) && t0 >= 1 && t1 >= t0 && t1 <= 1_000_000)) errors.push("ticks must be [min, max] integers, 1..1,000,000");
  if (errors.length) throw new Error(`Invalid proof spec: ${errors.join("; ")}`);
}

function genValue(spec, rnd, mode) {
  if (spec.type === "boolean") return rnd() < 0.5;
  if (spec.type === "enum") return spec.values[Math.floor(rnd() * spec.values.length)];
  const lo = spec.min ?? 0;
  const hi = spec.max ?? lo + 1;
  let v;
  if (mode === "corners") v = rnd() < 0.5 ? lo : hi;
  else {
    const r = rnd();
    v = r < 0.15 ? lo : r < 0.3 ? hi : lo + rnd() * (hi - lo); // boundary values are over-sampled
  }
  return spec.type === "integer" ? Math.round(v) : +v.toFixed(6);
}

/** Generate the case list deterministically from the spec seed. */
export function generateCases(spec, adapter) {
  const rnd = prng(spec.seed ?? 1);
  const names = Object.keys(spec.params ?? adapter.params);
  const [t0, t1] = spec.ticks ?? [30, 360];
  const cases = [];
  for (let i = 0; i < (spec.cases ?? 30); i++) {
    const params = {};
    for (const k of names) {
      // A spec can pin a parameter to a list of values, or narrow its range.
      const s = spec.params?.[k];
      if (Array.isArray(s)) params[k] = s[Math.floor(rnd() * s.length)];
      else params[k] = genValue({ ...adapter.params[k], ...(s ?? {}) }, rnd, spec.strategy);
    }
    const ticks = spec.strategy === "corners" ? t1 : t0 + Math.floor(rnd() * (t1 - t0 + 1));
    cases.push({ id: i, seed: 1 + Math.floor(rnd() * 100000), ticks, params });
  }
  return cases;
}

function judge(rec, spec) {
  const failures = [];
  if (rec.timed_out) failures.push({ kind: "timeout" });
  else if (!rec.done) failures.push({ kind: "did-not-finish", errors: rec.errors.slice(0, 3) });
  for (const a of rec.asserts) if (!a.ok && (!spec.checks || spec.checks.includes(a.name))) failures.push({ kind: "check", name: a.name, detail: a.detail ?? "" });
  for (const [k, v] of Object.entries(rec.metrics)) if (typeof v !== "number" || !Number.isFinite(v)) failures.push({ kind: "non-finite", metric: k, value: String(v) });
  for (const p of spec.properties ?? []) {
    const v = rec.metrics[p.metric];
    if (v === undefined) failures.push({ kind: "property", name: p.name ?? p.metric, detail: `metric ${p.metric} was not reported` });
    else if (!OPS[p.op](v, p.value)) failures.push({ kind: "property", name: p.name ?? `${p.metric} ${p.op} ${p.value}`, detail: `${p.metric} = ${v}` });
  }
  return failures;
}

const sig = (failures) => failures.map((f) => `${f.kind}:${f.name ?? f.metric ?? ""}`).sort().join("|");

async function pool(items, jobs, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

/**
 * Run a property spec. spec: { name, cases, seed, ticks:[min,max], params:{name: {min,max}|[values]},
 * checks:[runner check names], properties:[{metric, op, value, name}], strategy: "random"|"corners",
 * budget:{max_runs, max_seconds}, jobs, shrink }
 */
export async function runProof(ws, spec, { godot = null, log = () => {} } = {}) {
  const adapter = loadAdapter(ws);
  validateSpec(spec, adapter);
  const exe = requireGodot(godot ?? resolveGodot(ws));
  const projectDir = checkRunTarget(ws, { scene: adapter.scene, timeout_s: adapter.timeout_s });
  const started = Date.now();
  const maxRuns = spec.budget?.max_runs ?? 400;
  const maxMs = (spec.budget?.max_seconds ?? 600) * 1000;
  let runs = 0;
  const over = () => runs >= maxRuns || Date.now() - started > maxMs;
  const exec = async (c) => {
    runs++;
    validateParams(adapter, c.params);
    const scenario = { name: `proof-${spec.name}`, scene: adapter.scene, frames: c.ticks, timeout_s: adapter.timeout_s ?? 120 };
    const rec = await runOnce({ godot: exe, projectDir, scenario, seed: c.seed, params: c.params });
    return { ...c, failures: judge(rec, spec), metrics: rec.metrics };
  };
  const cases = generateCases(spec, adapter);
  const results = [];
  for (let i = 0; i < cases.length && !over(); i += 8) {
    const batch = cases.slice(i, i + 8).slice(0, Math.max(0, maxRuns - runs));
    results.push(...(await pool(batch, spec.jobs ?? 2, exec)));
    log(`${results.length}/${cases.length} cases`);
  }
  const failing = results.filter((r) => r.failures.length);
  // One counterexample per distinct failure signature, each shrunk to a minimal reproduction.
  const bySig = new Map();
  for (const f of failing) if (!bySig.has(sig(f.failures))) bySig.set(sig(f.failures), f);
  const counterexamples = [];
  for (const [s, f] of bySig) {
    const still = async (c) => {
      if (over()) return false;
      const r = await exec(c);
      return sig(r.failures).split("|").some((x) => s.split("|").includes(x)) ? r : false;
    };
    let min = { seed: f.seed, ticks: f.ticks, params: { ...f.params } };
    if (spec.shrink !== false) min = await shrink(min, still, adapter);
    const check = over() ? null : await exec(min);
    const repro = check ? sig(check.failures) === sig((await exec(min)).failures) : null;
    const file = writeRepro(ws, spec, min, counterexamples.length);
    counterexamples.push({ signature: s, failures: f.failures, original: { seed: f.seed, ticks: f.ticks, params: f.params }, minimal: min, minimal_failures: check?.failures ?? null, reproducible: repro, scenario: file });
  }
  const report = {
    name: spec.name,
    strategy: spec.strategy ?? "random",
    cases_planned: cases.length,
    cases_run: results.length,
    runs_total: runs,
    passed: results.length - failing.length,
    failed: failing.length,
    budget_exhausted: over(),
    counterexamples,
    seconds: +((Date.now() - started) / 1000).toFixed(1),
    verdict: failing.length ? "counterexamples found" : `no counterexample in ${results.length} cases (evidence, not proof)`,
  };
  const dir = join(ws, ".kie", "proof");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${spec.name}-report.json`), JSON.stringify(report, null, 1));
  recordHistory(ws, { kind: "proof", name: spec.name, cases: results.length, failed: failing.length, counterexamples: counterexamples.length });
  return report;
}

/**
 * Shrink a failing case: shorter runs first (binary search on ticks), then drop parameters
 * (runner defaults), then move numeric parameters toward their minimum while it still fails.
 */
export async function shrink(c, stillFails, adapter) {
  let cur = { ...c, params: { ...c.params } };
  let lo = 1;
  let hi = cur.ticks;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (await stillFails({ ...cur, ticks: mid })) hi = mid;
    else lo = mid + 1;
  }
  cur.ticks = hi;
  for (const k of Object.keys(cur.params)) {
    const { [k]: _, ...rest } = cur.params;
    if (await stillFails({ ...cur, params: rest })) cur.params = rest;
  }
  for (const k of Object.keys(cur.params)) {
    const spec = adapter.params[k];
    if (!spec || (spec.type !== "number" && spec.type !== "integer") || spec.min === undefined) continue;
    let a = spec.min;
    let b = cur.params[k];
    if (await stillFails({ ...cur, params: { ...cur.params, [k]: a } })) {
      cur.params[k] = a;
      continue;
    }
    for (let i = 0; i < 6 && Math.abs(b - a) > (spec.type === "integer" ? 1 : 1e-4); i++) {
      let m = (a + b) / 2;
      if (spec.type === "integer") m = Math.round(m);
      else m = +m.toFixed(6);
      if (await stillFails({ ...cur, params: { ...cur.params, [k]: m } })) b = m;
      else a = m;
    }
    cur.params[k] = b;
  }
  return cur;
}

function writeRepro(ws, spec, c, i) {
  const adapter = loadAdapter(ws);
  const name = `repro-${spec.name}-${i + 1}`;
  const scenario = { name, description: `Minimal reproduction found by kie proof (${spec.name}).`, scene: adapter.scene, frames: c.ticks, seeds: [c.seed], params: Object.fromEntries(Object.entries(c.params).map(([k, v]) => [k, [v]])), timeout_s: adapter.timeout_s ?? 120 };
  const dir = join(ws, ".kie", "scenarios");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(scenario, null, 2) + "\n");
  return `.kie/scenarios/${name}.json`;
}

export function loadSpec(ws, nameOrObj) {
  if (typeof nameOrObj === "object") return nameOrObj;
  if (!/^[\w-]{1,60}$/.test(nameOrObj)) throw new Error(`Bad spec name: ${nameOrObj}`);
  const p = join(ws, ".kie", "proof", `${nameOrObj}.json`);
  if (!existsSync(p)) throw new Error(`No proof spec .kie/proof/${nameOrObj}.json`);
  return JSON.parse(readFileSync(p, "utf8"));
}

/** Nemesis: adversarial defaults on top of a spec (all-corner parameters, longest runs, stock sanity). */
export function nemesisSpec(base = {}) {
  return {
    name: base.name ?? "nemesis",
    strategy: "corners",
    cases: base.cases ?? 24,
    seed: base.seed ?? 7,
    ticks: base.ticks ?? [720, 720],
    properties: [
      { metric: "food", op: ">=", value: 0, name: "no negative food stock" },
      { metric: "treasury", op: ">", value: -1e-6, name: "treasury never negative" },
      { metric: "food", op: "<", value: 1e9, name: "no runaway food generation" },
      { metric: "population", op: "<", value: 1e9, name: "no runaway population" },
      ...(base.properties ?? []),
    ],
    ...(base.params ? { params: base.params } : {}),
    budget: base.budget ?? { max_runs: 120, max_seconds: 600 },
    jobs: base.jobs ?? 2,
  };
}

export const caseHash = (c) => createHash("sha1").update(JSON.stringify(c)).digest("hex").slice(0, 10);
