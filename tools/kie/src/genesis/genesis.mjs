// KIE Genesis: declarative gameplay mechanics.
//
// A model (.kie/genesis/<name>.json) declares stocks (conserved quantities that change only
// through transfers), vars (free state, clamped to their ranges), params, derived values,
// mechanics (when / every / after / transfers / effects), player actions, invariants, goals
// and scenarios. The interpreter is deterministic for a given seed: mechanics run in a fixed
// order, randomness only comes from rand() on the run's seeded generator, and every transfer
// is ledgered so stock conservation is checked exactly, not assumed.
//
// This is a structured schema with a small expression language, not a programming language:
// no loops, no user functions, no I/O.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { compileExpr } from "./expr.mjs";
import { prng } from "../proof/proof.mjs";

const NAME = /^[a-z_][a-z0-9_]{0,47}$/;
const ENDPOINT = /^@[a-z_][a-z0-9_]{0,47}$/;
const RESERVED = new Set(["tick", "true", "false"]);

// ---------- validation and compilation ----------

/** Validate and compile a model. Throws one Error listing every problem found. */
export function compileModel(model) {
  const errors = [];
  const err = (path, msg) => errors.push(`${path}: ${msg}`);
  if (!model || typeof model !== "object") throw new Error("Invalid Genesis model: not an object");
  if (model.genesis !== 1) err("genesis", "must be 1 (schema version)");
  if (!model.name || !/^[\w-]{1,60}$/.test(model.name)) err("name", "letters, digits, - and _ only");
  if (!/^\d+\.\d+\.\d+$/.test(model.version ?? "")) err("version", "semantic version such as 1.0.0");

  const stocks = model.stocks ?? {}, vars = model.vars ?? {}, params = model.params ?? {}, derived = model.derived ?? {};
  const kinds = new Map();
  for (const [group, obj] of [["stocks", stocks], ["vars", vars], ["params", params], ["derived", derived]]) {
    for (const k of Object.keys(obj)) {
      if (!NAME.test(k) || RESERVED.has(k)) err(`${group}.${k}`, "invalid name");
      else if (kinds.has(k)) err(`${group}.${k}`, `already declared in ${kinds.get(k)}`);
      else kinds.set(k, group);
    }
  }
  if (!Object.keys(stocks).length) err("stocks", "declare at least one stock");
  for (const [k, s] of Object.entries(stocks)) {
    if (typeof s.init !== "number" || !(s.init >= 0) || !Number.isFinite(s.init)) err(`stocks.${k}.init`, "a finite number >= 0");
  }
  for (const [k, v] of Object.entries(vars)) {
    if (typeof v.init !== "number" || !Number.isFinite(v.init)) err(`vars.${k}.init`, "a finite number");
    if (v.min !== undefined && v.max !== undefined && v.min > v.max) err(`vars.${k}`, "min > max");
  }
  for (const [k, p] of Object.entries(params)) {
    if (typeof p.default !== "number") err(`params.${k}.default`, "a number");
    if (typeof p.min !== "number" || typeof p.max !== "number" || p.min > p.max) err(`params.${k}`, "needs numeric min <= max");
    else if (p.default < p.min || p.default > p.max) err(`params.${k}.default`, "outside [min, max]");
  }

  const known = new Set([...kinds.keys(), "tick"]);
  const expr = (path, src, allowed = known) => {
    try {
      const e = compileExpr(src);
      for (const n of e.names) if (n !== "$rand" && !allowed.has(n)) err(path, `unknown name "${n}"`);
      return e;
    } catch (e) {
      err(path, e.message);
      return { fn: () => 0, names: new Set(), src: String(src) };
    }
  };

  // Derived values may use earlier derived values only (declaration order), so there is no cycle.
  const derivedC = [];
  const seenDerived = new Set([...Object.keys(stocks), ...Object.keys(vars), ...Object.keys(params), "tick"]);
  for (const [k, src] of Object.entries(derived)) {
    derivedC.push({ name: k, e: expr(`derived.${k}`, src, seenDerived) });
    seenDerived.add(k);
  }

  const mechanics = Array.isArray(model.mechanics) ? model.mechanics : [];
  if (!mechanics.length) err("mechanics", "declare at least one mechanic");
  const ids = new Set();
  const mechC = [];
  for (const [i, m] of mechanics.entries()) {
    const at = `mechanics[${m?.id ?? i}]`;
    if (!m?.id || !NAME.test(m.id)) { err(at, "id: lower-case name"); continue; }
    if (ids.has(m.id)) err(at, "duplicate id");
    ids.add(m.id);
    if (m.every !== undefined && !(Number.isInteger(m.every) && m.every >= 1)) err(`${at}.every`, "integer >= 1");
    const transfers = [];
    for (const [j, t] of (m.transfers ?? []).entries()) {
      const tp = `${at}.transfers[${j}]`;
      for (const side of ["from", "to"]) {
        const v = t[side];
        if (!(ENDPOINT.test(v ?? "") || kinds.get(v) === "stocks")) err(`${tp}.${side}`, `"${v}" is neither a stock nor an @endpoint`);
      }
      if (t.from === t.to) err(tp, "from and to are the same");
      if (ENDPOINT.test(t.from ?? "") && ENDPOINT.test(t.to ?? "")) err(tp, "a transfer must touch at least one stock");
      transfers.push({ from: t.from, to: t.to, e: expr(`${tp}.amount`, t.amount ?? 0) });
    }
    const effects = [];
    for (const [j, f] of (m.effects ?? []).entries()) {
      const fp = `${at}.effects[${j}]`;
      if (kinds.get(f.var) === "stocks") err(`${fp}.var`, `"${f.var}" is a stock: stocks change only through transfers`);
      else if (kinds.get(f.var) !== "vars") err(`${fp}.var`, `"${f.var}" is not a var`);
      effects.push({ var: f.var, e: expr(`${fp}.value`, f.value ?? 0) });
    }
    if (!transfers.length && !effects.length) err(at, "does nothing: add transfers or effects");
    mechC.push({
      id: m.id, version: m.version ?? 1, doc: m.doc ?? "", action: m.action === true, every: m.every ?? 1,
      after: m.after ?? [], when: expr(`${at}.when`, m.when ?? true), transfers, effects,
    });
  }
  for (const m of mechC) for (const a of m.after) if (!ids.has(a)) err(`mechanics[${m.id}].after`, `unknown mechanic "${a}"`);

  // Invariants, goals and expectations see state, params and tick (not derived values).
  const stateNames = new Set([...Object.keys(stocks), ...Object.keys(vars), ...Object.keys(params), "tick"]);
  const invariants = (model.invariants ?? []).map((inv, i) => ({ id: inv.id ?? `invariant_${i}`, e: expr(`invariants[${inv.id ?? i}]`, inv.expr, stateNames) }));
  // A goal is "expr" or { expr, kind: "win" | "fail" }; fail goals mark states to avoid.
  const goals = Object.entries(model.goals ?? {}).map(([k, g]) => {
    const kind = typeof g === "object" && g ? g.kind ?? "win" : "win";
    if (!["win", "fail"].includes(kind)) err(`goals.${k}.kind`, "win or fail");
    return { id: k, kind, e: expr(`goals.${k}`, typeof g === "object" && g ? g.expr : g, stateNames) };
  });
  const scenarios = (model.scenarios ?? []).map((s, i) => {
    const sp = `scenarios[${s.name ?? i}]`;
    if (!s.name || !/^[\w-]{1,60}$/.test(s.name)) err(sp, "name required");
    for (const k of Object.keys(s.params ?? {})) if (kinds.get(k) !== "params") err(`${sp}.params.${k}`, "unknown param");
    for (const a of s.actions ?? []) if (!mechC.find((m) => m.id === a.action && m.action)) err(`${sp}.actions`, `"${a.action}" is not an action mechanic`);
    if (s.ticks !== undefined && !(Number.isInteger(s.ticks) && s.ticks >= 1 && s.ticks <= 1_000_000)) err(`${sp}.ticks`, "integer 1..1,000,000");
    return { ...s, expectC: (s.expect ?? []).map((x, j) => expr(`${sp}.expect[${j}]`, x, stateNames)) };
  });

  // Fixed execution order: declaration order, moved so every mechanic runs after the ones it names.
  let order = [];
  try { order = topoOrder(mechC); } catch (e) { err("mechanics", e.message); }
  if (errors.length) throw new Error(`Invalid Genesis model "${model.name ?? "?"}":\n  - ${errors.join("\n  - ")}`);
  return { model, stocks, vars, params, derived: derivedC, mechanics: order, invariants, goals, scenarios, hash: modelHash(model) };
}

function topoOrder(mechs) {
  const byId = new Map(mechs.map((m) => [m.id, m]));
  const out = [], state = new Map();
  const visit = (m, path) => {
    if (state.get(m.id) === 2) return;
    if (state.get(m.id) === 1) throw new Error(`"after" cycle: ${[...path, m.id].join(" -> ")}`);
    state.set(m.id, 1);
    for (const a of m.after) if (byId.has(a)) visit(byId.get(a), [...path, m.id]);
    state.set(m.id, 2);
    out.push(m);
  };
  for (const m of mechs) visit(m, []);
  return out;
}

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
const sha = (s) => createHash("sha256").update(s).digest("hex");
export function modelHash(model) { return sha(canonical(model)).slice(0, 16); }

// ---------- execution ----------

/** Initial state for a compiled model: stocks and vars at their init values. */
export function initialState(c) {
  const s = {};
  for (const [k, v] of Object.entries(c.stocks)) s[k] = v.init;
  for (const [k, v] of Object.entries(c.vars)) s[k] = v.init;
  return s;
}

export function resolveParams(c, overrides = {}) {
  const p = {};
  for (const [k, d] of Object.entries(c.params)) {
    const v = overrides[k] ?? d.default;
    if (typeof v !== "number" || !Number.isFinite(v) || v < d.min || v > d.max) throw new Error(`param ${k}=${v} outside [${d.min}, ${d.max}]`);
    p[k] = v;
  }
  for (const k of Object.keys(overrides)) if (!(k in c.params)) throw new Error(`unknown param ${k}`);
  return p;
}

function clampVar(def, v) {
  if (!Number.isFinite(v)) return def.min ?? 0;
  if (def.integer) v = Math.round(v);
  if (def.min !== undefined && v < def.min) v = def.min;
  if (def.max !== undefined && v > def.max) v = def.max;
  return v;
}

/** Derived values, computed once at the start of each tick (so one rand() draw per value per tick). */
function derivedValues(c, state, params, tick, rng) {
  const e = Object.assign({ tick }, params, state);
  const out = {};
  for (const d of c.derived) out[d.name] = e[d.name] = d.e.fn(e, rng);
  return out;
}
/** Environment for expressions: current state, params, this tick's derived values and tick. */
const env = (state, params, tick, dv) => Object.assign({ tick }, params, dv, state);

/** Apply one mechanic to state in place; returns true if it fired. Ledger is updated. */
function apply(c, m, state, e, rng, ledger) {
  if (!m.when.fn(e, rng)) return false;
  // Amounts and effect values are evaluated against the state at the start of the mechanic.
  const amounts = m.transfers.map((t) => t.e.fn(e, rng));
  const values = m.effects.map((f) => f.e.fn(e, rng));
  m.transfers.forEach((t, i) => {
    let a = amounts[i];
    if (!Number.isFinite(a) || a <= 0) return;
    if (t.from[0] !== "@") a = Math.min(a, state[t.from]); // a stock cannot go below zero
    if (a <= 0) return;
    if (t.from[0] !== "@") { state[t.from] -= a; ledger[t.from].out += a; }
    if (t.to[0] !== "@") { state[t.to] += a; ledger[t.to].in += a; }
    const key = `${m.id}:${t.from}->${t.to}`;
    ledger.$flows[key] = (ledger.$flows[key] ?? 0) + a;
  });
  m.effects.forEach((f, i) => { state[f.var] = clampVar(c.vars[f.var], values[i]); });
  return true;
}

/**
 * Advance one tick: derived values, then mechanics in order (actions only if chosen).
 * `chosen` is a Set of action ids to fire this tick if enabled.
 */
export function step(c, state, params, tick, rng, ledger, fired, chosen = null) {
  const dv = derivedValues(c, state, params, tick, rng);
  for (const m of c.mechanics) {
    if (m.action && !(chosen && chosen.has(m.id))) continue;
    if (!m.action && tick % m.every !== 0) continue;
    const e = env(state, params, tick, dv);
    if (apply(c, m, state, e, rng, ledger)) fired[m.id] = (fired[m.id] ?? 0) + 1;
  }
}

/** Actions whose condition holds in this state (no side effects; rand() in a condition is not allowed to count). */
export function enabledActions(c, state, params, tick) {
  const noRand = () => 0.5;
  const e = env(state, params, tick, derivedValues(c, state, params, tick, noRand));
  return c.mechanics.filter((m) => m.action && m.when.fn(e, noRand)).map((m) => m.id);
}

export function newLedger(c, state) {
  const l = { $flows: {} };
  for (const k of Object.keys(c.stocks)) l[k] = { init: state[k], in: 0, out: 0 };
  return l;
}

/** Conservation per stock: final == init + in - out, error relative to gross flow. */
export function conservation(c, state, ledger) {
  const out = {};
  for (const k of Object.keys(c.stocks)) {
    const L = ledger[k];
    const gross = L.init + L.in + L.out;
    const err = Math.abs(state[k] - (L.init + L.in - L.out)) / Math.max(1, gross);
    out[k] = { ok: err < 1e-9, rel_error: err, in: L.in, out: L.out };
  }
  return out;
}

export function stateHash(state) {
  return sha(canonical(Object.fromEntries(Object.entries(state).map(([k, v]) => [k, Number(v.toPrecision(12))])))).slice(0, 16);
}

/**
 * Run a model. opts: params, seed, ticks, actions [{tick, action}], policy(state, enabled, tick) -> [ids],
 * sample (series interval). Returns final state, series, ledger flows, conservation, invariants, goals.
 */
export function run(c, opts = {}) {
  const params = resolveParams(c, opts.params ?? {});
  const ticks = opts.ticks ?? 120;
  if (!(Number.isInteger(ticks) && ticks >= 1 && ticks <= 1_000_000)) throw new Error("ticks: integer 1..1,000,000");
  const rng = prng(opts.seed ?? 1);
  const state = initialState(c);
  const ledger = newLedger(c, state);
  const fired = {};
  const violations = [];
  const goalsReached = {};
  const series = [];
  const sample = opts.sample ?? Math.max(1, Math.floor(ticks / 60));
  const scripted = new Map();
  for (const a of opts.actions ?? []) {
    if (!scripted.has(a.tick)) scripted.set(a.tick, new Set());
    scripted.get(a.tick).add(a.action);
  }
  const check = (tick) => {
    const e = Object.assign({ tick }, params, state);
    for (const inv of c.invariants) {
      if (violations.some((v) => v.id === inv.id)) continue;
      if (!inv.e.fn(e, () => 0.5)) violations.push({ id: inv.id, tick, state: { ...state } });
    }
    for (const g of c.goals) if (goalsReached[g.id] === undefined && g.e.fn(e, () => 0.5)) goalsReached[g.id] = tick;
  };
  check(0);
  series.push({ tick: 0, ...state });
  for (let t = 1; t <= ticks; t++) {
    let chosen = scripted.get(t) ?? null;
    if (opts.policy) {
      const picks = opts.policy(state, enabledActions(c, state, params, t), t, rng) ?? [];
      chosen = new Set([...(chosen ?? []), ...picks]);
    }
    step(c, state, params, t, rng, ledger, fired, chosen);
    check(t);
    if (t % sample === 0 || t === ticks) series.push({ tick: t, ...state });
  }
  const cons = conservation(c, state, ledger);
  return {
    model: c.model.name, model_version: c.model.version, model_hash: c.hash,
    seed: opts.seed ?? 1, ticks, params, final: state, hash: stateHash(state),
    fired, flows: ledger.$flows, conservation: cons,
    conserved: Object.values(cons).every((x) => x.ok),
    violations: violations.map((v) => ({ id: v.id, tick: v.tick })),
    goals: goalsReached, series,
  };
}

// ---------- inspection, tests, docs, versions ----------

/** What each mechanic reads and writes, data dependencies between mechanics and order hazards. */
export function dependencies(c) {
  const derivedReads = new Map(c.derived.map((d) => [d.name, d.e.names]));
  const expand = (names) => {
    const out = new Set();
    const add = (n) => {
      if (n === "$rand") return out.add("rand()");
      if (derivedReads.has(n)) { out.add(n); for (const x of derivedReads.get(n)) add(x); } else out.add(n);
    };
    for (const n of names) add(n);
    return out;
  };
  const nodes = c.mechanics.map((m) => {
    const reads = new Set();
    for (const n of expand(m.when.names)) reads.add(n);
    for (const t of m.transfers) { for (const n of expand(t.e.names)) reads.add(n); if (t.from[0] !== "@") reads.add(t.from); }
    for (const f of m.effects) for (const n of expand(f.e.names)) reads.add(n);
    const writes = new Set([...m.transfers.flatMap((t) => [t.from, t.to].filter((x) => x[0] !== "@")), ...m.effects.map((f) => f.var)]);
    return { id: m.id, action: m.action, reads: [...reads].sort(), writes: [...writes].sort(), endpoints: [...new Set(m.transfers.flatMap((t) => [t.from, t.to].filter((x) => x[0] === "@")))] };
  });
  const edges = [];
  const pos = new Map(c.mechanics.map((m, i) => [m.id, i]));
  for (const a of nodes) for (const b of nodes) {
    if (a === b) continue;
    const shared = a.writes.filter((w) => b.reads.includes(w));
    if (shared.length) edges.push({ from: a.id, to: b.id, via: shared, same_tick: pos.get(a.id) < pos.get(b.id) });
  }
  const unused = Object.keys({ ...c.vars, ...c.params }).filter((k) => !nodes.some((n) => n.reads.includes(k)) && !c.invariants.some((i) => i.e.names.has(k)) && !c.goals.some((g) => g.e.names.has(k)));
  const neverWritten = Object.keys(c.vars).filter((k) => !nodes.some((n) => n.writes.includes(k)));
  return { order: c.mechanics.map((m) => m.id), mechanics: nodes, edges, unused, never_written: neverWritten };
}

/** Generated test cases: defaults, each param at its bounds, declared scenarios. */
export function generateTests(c, { ticks = 120, seeds = [1, 2] } = {}) {
  const cases = [];
  for (const seed of seeds) cases.push({ name: `defaults-seed${seed}`, params: {}, seed, ticks });
  for (const [k, p] of Object.entries(c.params)) {
    if (p.min !== p.default) cases.push({ name: `${k}-min`, params: { [k]: p.min }, seed: 1, ticks });
    if (p.max !== p.default) cases.push({ name: `${k}-max`, params: { [k]: p.max }, seed: 1, ticks });
  }
  for (const s of c.scenarios) cases.push({ name: `scenario:${s.name}`, params: s.params ?? {}, seed: s.seed ?? 1, ticks: s.ticks ?? ticks, actions: s.actions ?? [], expect: s.expectC, expectSrc: s.expect ?? [] });
  return cases;
}

/** Run generated tests: invariants, conservation, determinism (each case twice), scenario expectations. */
export function runTests(c, opts = {}) {
  const results = generateTests(c, opts).map((tc) => {
    const r = run(c, tc);
    const again = run(c, tc);
    const failures = [];
    for (const v of r.violations) failures.push(`invariant ${v.id} broken at tick ${v.tick}`);
    for (const [k, x] of Object.entries(r.conservation)) if (!x.ok) failures.push(`stock ${k} not conserved (rel. error ${x.rel_error.toExponential(2)})`);
    if (again.hash !== r.hash) failures.push("not deterministic: same seed, different final state");
    (tc.expect ?? []).forEach((e, i) => {
      if (!e.fn(Object.assign({ tick: r.ticks }, r.params, r.final), () => 0.5)) failures.push(`expectation failed: ${tc.expectSrc[i]}`);
    });
    return { name: tc.name, ok: failures.length === 0, failures, hash: r.hash, final: r.final };
  });
  return { model: c.model.name, version: c.model.version, passed: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length, results };
}

/** Markdown documentation generated from the model. */
export function renderDocs(c) {
  const m = c.model, d = dependencies(c);
  const L = [`# ${m.name} (v${m.version})`, "", m.description ?? "", "", `Model hash: \`${c.hash}\``, "", "## State", "", "| Name | Kind | Initial | Range |", "| --- | --- | --- | --- |"];
  for (const [k, s] of Object.entries(c.stocks)) L.push(`| ${k} | stock (conserved) | ${s.init} | >= 0 |`);
  for (const [k, v] of Object.entries(c.vars)) L.push(`| ${k} | var${v.integer ? " (integer)" : ""} | ${v.init} | ${v.min ?? "-inf"} .. ${v.max ?? "inf"} |`);
  L.push("", "## Parameters", "", "| Name | Default | Range | Doc |", "| --- | --- | --- | --- |");
  for (const [k, p] of Object.entries(c.params)) L.push(`| ${k} | ${p.default} | ${p.min} .. ${p.max} | ${p.doc ?? ""} |`);
  if (c.derived.length) { L.push("", "## Derived each tick", ""); for (const x of c.derived) L.push(`- \`${x.name} = ${x.e.src}\``); }
  L.push("", "## Mechanics (execution order)", "");
  for (const mm of c.mechanics) {
    const n = d.mechanics.find((x) => x.id === mm.id);
    L.push(`### ${mm.id}${mm.action ? " (player action)" : ""}`, "", mm.doc || "", "", `- when: \`${mm.when.src}\`${mm.every > 1 ? `, every ${mm.every} ticks` : ""}`);
    for (const t of mm.transfers) L.push(`- transfer \`${t.e.src}\` from ${t.from} to ${t.to}`);
    for (const f of mm.effects) L.push(`- set ${f.var} = \`${f.e.src}\``);
    L.push(`- reads: ${n.reads.join(", ") || "nothing"}; writes: ${n.writes.join(", ")}`, "");
  }
  if (c.invariants.length) { L.push("## Invariants", ""); for (const i of c.invariants) L.push(`- ${i.id}: \`${i.e.src}\``); L.push(""); }
  if (c.goals.length) { L.push("## Goals", ""); for (const g of c.goals) L.push(`- ${g.id}${g.kind === "fail" ? " (failure)" : ""}: \`${g.e.src}\``); L.push(""); }
  if (d.edges.length) { L.push("## Data dependencies", ""); for (const e of d.edges) L.push(`- ${e.from} -> ${e.to} via ${e.via.join(", ")}${e.same_tick ? "" : " (seen next tick)"}`); L.push(""); }
  if (d.unused.length || d.never_written.length) {
    L.push("## Warnings", "");
    for (const u of d.unused) L.push(`- ${u} is declared but never read`);
    for (const u of d.never_written) L.push(`- var ${u} is never changed by a mechanic`);
  }
  return L.join("\n");
}

/** Compare two versions of a model and say which semantic-version bump the change needs. */
export function diffModels(a, b) {
  const ma = new Map((a.mechanics ?? []).map((m) => [m.id, canonical({ ...m, doc: undefined })]));
  const mb = new Map((b.mechanics ?? []).map((m) => [m.id, canonical({ ...m, doc: undefined })]));
  const changes = [];
  for (const [id, h] of ma) {
    if (!mb.has(id)) changes.push({ kind: "removed", what: `mechanic ${id}`, bump: "major" });
    else if (mb.get(id) !== h) changes.push({ kind: "changed", what: `mechanic ${id}`, bump: "minor" });
  }
  for (const id of mb.keys()) if (!ma.has(id)) changes.push({ kind: "added", what: `mechanic ${id}`, bump: "minor" });
  for (const g of ["stocks", "vars", "params"]) {
    const A = a[g] ?? {}, B = b[g] ?? {};
    for (const k of Object.keys(A)) {
      if (!(k in B)) changes.push({ kind: "removed", what: `${g}.${k}`, bump: "major" });
      else if (canonical(A[k]) !== canonical(B[k])) changes.push({ kind: "changed", what: `${g}.${k}`, bump: "minor" });
    }
    for (const k of Object.keys(B)) if (!(k in A)) changes.push({ kind: "added", what: `${g}.${k}`, bump: "minor" });
  }
  if (!changes.length && canonical(a) !== canonical(b)) changes.push({ kind: "changed", what: "documentation or metadata", bump: "patch" });
  const rank = { none: 0, patch: 1, minor: 2, major: 3 };
  const needed = changes.reduce((x, ch) => (rank[ch.bump] > rank[x] ? ch.bump : x), "none");
  const [a1, a2, a3] = (a.version ?? "0.0.0").split(".").map(Number), [b1, b2, b3] = (b.version ?? "0.0.0").split(".").map(Number);
  const actual = b1 > a1 ? "major" : b1 === a1 && b2 > a2 ? "minor" : b1 === a1 && b2 === a2 && b3 > a3 ? "patch" : "none";
  return { from: a.version, to: b.version, changes, needed_bump: needed, actual_bump: actual, version_ok: rank[actual] >= rank[needed] };
}

// ---------- files ----------

export function genesisDir(workspace) { return join(workspace, ".kie", "genesis"); }

export function listModels(workspace) {
  const d = genesisDir(workspace);
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
}

export function loadModel(workspace, name) {
  if (!/^[\w-]{1,60}$/.test(name ?? "")) throw new Error("model name: letters, digits, - and _ only");
  const p = join(genesisDir(workspace), `${name}.json`);
  if (!existsSync(p)) throw new Error(`No Genesis model ${name} (.kie/genesis/${name}.json). Available: ${listModels(workspace).join(", ") || "none"}`);
  return compileModel(JSON.parse(readFileSync(p, "utf8")));
}
