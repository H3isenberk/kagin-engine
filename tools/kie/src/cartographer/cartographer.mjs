// KIE Gameplay Cartographer: bounded exploration of a Genesis model's gameplay state space.
//
// A node is an abstract state: every stock and var rounded to a quantum, so nearby states merge.
// From each node the explorer tries "wait" and every enabled player action, then advances
// `step_ticks` ticks. Randomness inside a transition comes from a generator seeded by the
// node's key and the action, so the graph is a deterministic function of the model, the seed
// and the quantum. Exploration is breadth-first and stops at max_states / max_depth /
// max_seconds; a truncated map is reported as truncated, never as complete.
import { createHash } from "node:crypto";
import { conservation, enabledActions, initialState, newLedger, resolveParams, step } from "../genesis/genesis.mjs";
import { prng } from "../proof/proof.mjs";

function quantize(c, state, quantum) {
  const parts = [];
  for (const k of [...Object.keys(c.stocks), ...Object.keys(c.vars)]) {
    const q = quantum[k] ?? (c.vars[k]?.integer ? 1 : defaultQuantum(c, k));
    parts.push(`${k}=${Math.round(state[k] / q)}`);
  }
  return parts.join("|");
}

// Default: 1/20 of the initial value for stocks (at least 1), 0.05 for bounded vars.
function defaultQuantum(c, k) {
  if (c.stocks[k]) return Math.max(1, c.stocks[k].init / 20);
  const v = c.vars[k];
  if (v.min !== undefined && v.max !== undefined) return Math.max(1e-9, (v.max - v.min) / 20);
  return Math.max(1, Math.abs(v.init) / 20);
}

const seedOf = (seed, key, action) => createHash("sha256").update(`${seed}|${key}|${action}`).digest().readUInt32LE(0);

/**
 * Explore. opts: params, seed, step_ticks (10), max_states (5000), max_depth (30), max_seconds (20),
 * quantum {name: size}. Returns the map summary; `graph: true` also returns nodes and edges.
 */
export function explore(c, opts = {}) {
  const params = resolveParams(c, opts.params ?? {});
  const stepTicks = clampInt(opts.step_ticks ?? 10, 1, 10000, "step_ticks");
  const maxStates = clampInt(opts.max_states ?? 5000, 1, 200000, "max_states");
  const maxDepth = clampInt(opts.max_depth ?? 30, 1, 1000, "max_depth");
  const maxMs = Math.min(opts.max_seconds ?? 20, 600) * 1000;
  const quantum = opts.quantum ?? {};
  const seed = opts.seed ?? 1;
  const t0 = performance.now();

  const evalGoals = (state, tick) => {
    const e = Object.assign({ tick }, params, state);
    return c.goals.filter((g) => g.e.fn(e, () => 0.5)).map((g) => g.id);
  };
  const evalInv = (state, tick) => {
    const e = Object.assign({ tick }, params, state);
    return c.invariants.filter((i) => !i.e.fn(e, () => 0.5)).map((i) => i.id);
  };
  const failGoals = new Set(c.goals.filter((g) => g.kind === "fail").map((g) => g.id));
  const winGoals = new Set(c.goals.filter((g) => g.kind !== "fail").map((g) => g.id));

  const s0 = initialState(c);
  const nodes = [];
  const index = new Map();
  const add = (state, tick, depth, parent, via) => {
    const key = quantize(c, state, quantum);
    if (index.has(key)) return { id: index.get(key), fresh: false };
    const goals = evalGoals(state, tick);
    const n = { id: nodes.length, key, state, tick, depth, parent, via, goals, broken: evalInv(state, tick), out: [], expanded: false, terminal: goals.some((g) => failGoals.has(g)) };
    nodes.push(n);
    index.set(key, n.id);
    return { id: n.id, fresh: true };
  };
  add(s0, 0, 0, null, null);

  const firedAnywhere = {}, enabledAnywhere = new Set();
  let transitions = 0, merges = 0, backEdges = 0, conservationFailures = [];
  let truncated = null;
  for (let qi = 0; qi < nodes.length; qi++) {
    const n = nodes[qi];
    if (n.terminal || n.broken.length) continue; // do not explore past a failure
    if (n.depth >= maxDepth) { truncated ??= "max_depth"; continue; }
    if (performance.now() - t0 > maxMs) { truncated = "max_seconds"; break; }
    const enabled = enabledActions(c, n.state, params, n.tick + 1);
    for (const a of enabled) enabledAnywhere.add(a);
    for (const choice of ["wait", ...enabled]) {
      if (nodes.length >= maxStates) { truncated = "max_states"; break; }
      const state = { ...n.state };
      const rng = prng(seedOf(seed, n.key, choice));
      const ledger = newLedger(c, state);
      const fired = {};
      for (let t = 1; t <= stepTicks; t++) step(c, state, params, n.tick + t, rng, ledger, fired, t === 1 && choice !== "wait" ? new Set([choice]) : null);
      for (const [k, v] of Object.entries(fired)) firedAnywhere[k] = (firedAnywhere[k] ?? 0) + v;
      const cons = conservation(c, state, ledger);
      for (const [k, x] of Object.entries(cons)) if (!x.ok && conservationFailures.length < 10) conservationFailures.push({ stock: k, from: n.id, action: choice });
      const r = add(state, n.tick + stepTicks, n.depth + 1, n.id, choice);
      transitions++;
      if (!r.fresh) { merges++; if (nodes[r.id].depth <= n.depth) backEdges++; }
      n.out.push({ to: r.id, action: choice });
    }
    n.expanded = n.out.length > 0 && truncated !== "max_states";
    if (truncated === "max_states") break;
  }

  // Which nodes can reach a win goal inside the explored graph (reverse reachability).
  const rev = nodes.map(() => []);
  for (const n of nodes) for (const e of n.out) rev[e.to].push(n.id);
  const backReach = (seeds) => {
    const mark = new Array(nodes.length).fill(false);
    const stack = seeds.map((n) => n.id);
    for (const i of stack) mark[i] = true;
    while (stack.length) { const i = stack.pop(); for (const p of rev[i]) if (!mark[p]) { mark[p] = true; stack.push(p); } }
    return mark;
  };
  const canWin = backReach(nodes.filter((n) => n.goals.some((g) => winGoals.has(g))));
  // Open = not expanded and not a failure/violation: its future is unknown, so anything that can reach it is undetermined.
  const canReachOpen = backReach(nodes.filter((n) => !n.expanded && !n.terminal && !n.broken.length));

  const pathTo = (id) => {
    const p = [];
    for (let n = nodes[id]; n.parent !== null; n = nodes[n.parent]) p.unshift(n.via);
    return p;
  };
  const goals = {};
  for (const g of c.goals) {
    const first = nodes.find((n) => n.goals.includes(g.id)); // BFS order: shallowest first
    goals[g.id] = first
      ? { kind: g.kind, reached: true, depth: first.depth, tick: first.tick, path: pathTo(first.id).filter((a) => a !== "wait").length <= 20 ? compress(pathTo(first.id)) : "(long)" }
      : { kind: g.kind, reached: false, note: truncated ? `not reached within the explored ${nodes.length} states (exploration truncated: ${truncated})` : "unreachable: the whole bounded space was explored" };
  }
  // Dead end (proven): every state reachable from it was explored and none reaches a win goal.
  const deadEnds = winGoals.size ? nodes.filter((n) => !n.terminal && !canWin[n.id] && !canReachOpen[n.id]) : [];
  const undetermined = winGoals.size ? nodes.filter((n) => !canWin[n.id] && canReachOpen[n.id]).length : 0;
  const actionsNeverEnabled = c.mechanics.filter((m) => m.action && !enabledAnywhere.has(m.id)).map((m) => m.id);
  const mechanicsNeverFired = c.mechanics.filter((m) => !firedAnywhere[m.id]).map((m) => m.id);
  const violations = nodes.filter((n) => n.broken.length).slice(0, 10).map((n) => ({ invariants: n.broken, depth: n.depth, path: compress(pathTo(n.id)) }));
  const out = {
    model: c.model.name, model_hash: c.hash, seed, params, step_ticks: stepTicks,
    budget: { max_states: maxStates, max_depth: maxDepth, max_seconds: maxMs / 1000 },
    truncated, complete: truncated === null,
    states: nodes.length, transitions, merged_transitions: merges, cycles_or_repeats: backEdges,
    max_depth_reached: nodes.reduce((m, n) => Math.max(m, n.depth), 0),
    goals,
    dead_ends: { count: deadEnds.length, undetermined_states: undetermined, examples: deadEnds.slice(0, 5).map((n) => ({ depth: n.depth, path: compress(pathTo(n.id)), state: round(n.state) })) },
    invariant_violations: violations,
    conservation_failures: conservationFailures,
    coverage: {
      actions_enabled: [...enabledAnywhere].sort(), actions_never_enabled: actionsNeverEnabled,
      mechanics_fired: Object.keys(firedAnywhere).sort(), mechanics_never_fired: mechanicsNeverFired,
    },
    seconds: +((performance.now() - t0) / 1000).toFixed(3),
  };
  if (opts.graph) out.graph = { nodes: nodes.map((n) => ({ id: n.id, depth: n.depth, goals: n.goals, state: round(n.state) })), edges: nodes.flatMap((n) => n.out.map((e) => [n.id, e.to, e.action])) };
  return out;
}

function compress(path) {
  const out = [];
  for (const a of path) {
    const last = out[out.length - 1];
    if (last && last.action === a) last.times++;
    else out.push({ action: a, times: 1 });
  }
  return out.map((x) => (x.times > 1 ? `${x.action} x${x.times}` : x.action)).join(", ") || "(start)";
}
const round = (s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, +v.toFixed(3)]));
function clampInt(v, lo, hi, name) {
  if (!Number.isInteger(v) || v < lo || v > hi) throw new Error(`${name}: integer ${lo}..${hi}`);
  return v;
}

export function renderMap(r) {
  const L = [`Gameplay map of ${r.model}: ${r.states} states, ${r.transitions} transitions, depth ${r.max_depth_reached} (${r.complete ? "bounded space fully explored" : `TRUNCATED by ${r.truncated}`}), ${r.seconds}s`];
  for (const [g, x] of Object.entries(r.goals)) L.push(`  goal ${g}${x.kind === "fail" ? " (failure)" : ""}: ${x.reached ? `reached at depth ${x.depth} (tick ${x.tick}) via ${x.path}` : x.note}`);
  L.push(`  proven dead ends (no way to any win goal): ${r.dead_ends.count}; undetermined (budget): ${r.dead_ends.undetermined_states}`);
  for (const d of r.dead_ends.examples) L.push(`    depth ${d.depth}: ${d.path}`);
  if (r.invariant_violations.length) for (const v of r.invariant_violations) L.push(`  INVARIANT ${v.invariants.join(", ")} broken via ${v.path}`);
  if (r.conservation_failures.length) L.push(`  CONSERVATION failures: ${r.conservation_failures.length}`);
  L.push(`  actions never enabled: ${r.coverage.actions_never_enabled.join(", ") || "none"}`);
  L.push(`  mechanics never fired: ${r.coverage.mechanics_never_fired.join(", ") || "none"}`);
  return L.join("\n");
}
