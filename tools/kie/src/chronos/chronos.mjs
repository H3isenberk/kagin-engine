// KIE Chronos: time-travel inspection for simulations that opt in through their Digital Twin
// adapter (.kie/twin.json with "chronos": true and a runner that uses addons/kie_sim/kie_chronos.gd).
// A timeline is one recorded run: periodic compressed state snapshots with SHA-256 state hashes
// and the runner's reported variables. Timelines can be branched from any snapshot with changed
// parameters or seeds, compared tick by tick, and searched for the first divergence.
// Nothing here makes an arbitrary Godot game reversible: the project's runner must be able to
// save and load its complete simulation state.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runScenario } from "../sim/sim.mjs";
import { loadAdapter, validateParams } from "../twin/twin.mjs";
import { recordHistory } from "../knowledge/knowledge.mjs";

const root = (ws) => join(ws, ".kie", "chronos");
const tlDir = (ws, id) => {
  if (!/^[\w-]{1,80}$/.test(id)) throw new Error(`Bad timeline id: ${id}`);
  return join(root(ws), id);
};

function adapterFor(ws) {
  const a = loadAdapter(ws);
  if (!a.chronos) throw new Error('This project\'s Digital Twin adapter does not support Chronos (add "chronos": true to .kie/twin.json after wiring addons/kie_sim/kie_chronos.gd into the runner).');
  return a;
}

export function loadTimeline(ws, id) {
  const p = join(tlDir(ws, id), "timeline.json");
  if (!existsSync(p)) throw new Error(`No timeline ${id}`);
  return JSON.parse(readFileSync(p, "utf8"));
}

export function listTimelines(ws) {
  if (!existsSync(root(ws))) return [];
  return readdirSync(root(ws))
    .filter((d) => existsSync(join(root(ws), d, "timeline.json")))
    .map((d) => {
      const t = loadTimeline(ws, d);
      return { id: t.id, parent: t.parent, branch_tick: t.branch_tick, seed: t.seed, params: t.params, ticks: [t.start_tick, t.end_tick], snapshots: t.snaps.length, bytes: t.bytes, break: t.break };
    });
}

/** Keep the snapshot set under a byte budget: always keep the first and last, thin evenly. */
export function enforceBudget(dir, snaps, maxBytes) {
  let total = snaps.reduce((s, x) => s + x.bytes, 0);
  if (!maxBytes || total <= maxBytes) return { snaps, pruned: 0 };
  const keep = [...snaps];
  let pruned = 0;
  while (total > maxBytes && keep.length > 2) {
    // Drop every other interior snapshot, from the end of the list backwards.
    for (let i = keep.length - 2; i >= 1 && total > maxBytes; i -= 2) {
      const [s] = keep.splice(i, 1);
      rmSync(join(dir, `t${s.tick}.snapz`), { force: true });
      s.pruned = true;
      total -= s.bytes;
      pruned++;
    }
  }
  return { snaps: keep, pruned };
}

/**
 * Record a timeline. opts: seed, params, ticks, every (snapshot interval), max_snapshots,
 * max_bytes, breakpoint (expression over the runner's variables, e.g. "riots > 0"),
 * from: { timeline, tick } to start from another timeline's snapshot (a branch).
 */
export async function record(ws, { seed = 1, params = {}, ticks = 360, every = 30, max_snapshots = 2000, max_bytes = 64 * 1024 * 1024, breakpoint = null, from = null, id = null, godot = null, world = false, ephemeral = false } = {}) {
  const a = adapterFor(ws);
  validateParams(a, params);
  if (!Number.isInteger(ticks) || ticks < 1 || ticks > 10_000_000) throw new Error("ticks must be an integer from 1 to 10,000,000");
  if (!Number.isInteger(every) || every < 1) throw new Error("every must be a positive integer");
  if (breakpoint !== null && (typeof breakpoint !== "string" || breakpoint.length > 300 || /[;`]|\b(OS|ClassDB|Engine|load|preload|FileAccess|DirAccess|JavaScriptBridge)\b/.test(breakpoint))) {
    throw new Error("breakpoint must be a short arithmetic/comparison expression over the runner's variables");
  }
  let snapIn = null;
  let startTick = 0;
  let parentSeed = null;
  if (from) {
    const p = loadTimeline(ws, from.timeline);
    const s = [...p.snaps].reverse().find((x) => x.tick <= from.tick && !x.pruned);
    if (!s) throw new Error(`Timeline ${from.timeline} has no snapshot at or before tick ${from.tick}`);
    snapIn = join(tlDir(ws, p.id), `t${s.tick}.snapz`);
    startTick = s.tick;
    parentSeed = p.seed;
    params = { ...p.params, ...params };
  }
  id ??= `${a.name}-${createHash("sha1").update(JSON.stringify([seed, params, ticks, every, from, Date.now(), Math.random()])).digest("hex").slice(0, 10)}`;
  const dir = tlDir(ws, id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const extra = [`--kie-chronos-dir=${dir}`, `--kie-chronos-every=${every}`, `--kie-chronos-max=${max_snapshots}`];
  if (breakpoint) extra.push(`--kie-break=${breakpoint}`);
  if (snapIn) extra.push(`${a.snapshot.in}=${snapIn}`);
  const r = await runScenario(ws, {
    name: `chronos-${a.name}`,
    scene: a.scene,
    frames: ticks,
    seeds: [seed],
    params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, [v]])),
    ...(a.fixed_fps ? { fixed_fps: a.fixed_fps } : {}),
    timeout_s: a.timeout_s ?? 120,
    world,
    extra_args: extra,
  }, { godot, jobs: 1, ephemeral });
  const raw = JSON.parse(readFileSync(r.result_file, "utf8")).raw_runs[0];
  if (ephemeral) rmSync(r.result_file, { force: true });
  let snaps = raw.chronos.filter((c) => c.kind === "snap").map((c) => ({ tick: c.tick, hash: c.hash, bytes: c.bytes, vars: c.vars }));
  const brk = raw.chronos.find((c) => c.kind === "break") ?? null;
  // Snapshot files are named by tick, so a branch's first capture overwrites nothing of the parent.
  const budget = enforceBudget(dir, snaps, max_bytes);
  snaps = budget.snaps;
  const t = {
    schema: "kie-chronos/1",
    id,
    adapter: a.name,
    parent: from?.timeline ?? null,
    branch_tick: from ? startTick : null,
    seed,
    params,
    every,
    start_tick: startTick,
    end_tick: brk ? brk.tick : startTick + ticks,
    break: brk,
    snaps,
    pruned: budget.pruned,
    bytes: snaps.reduce((s, x) => s + x.bytes, 0),
    ok: r.ok,
    errors: r.groups.flatMap((g) => g.errors).slice(0, 5),
    world_traces: r.world_traces ?? [],
    created: new Date().toISOString(),
    continues_parent_rng: from ? seed === parentSeed : null,
  };
  writeFileSync(join(dir, "timeline.json"), JSON.stringify(t, null, 1));
  if (!ephemeral) recordHistory(ws, { kind: "chronos", id, parent: t.parent, branch_tick: t.branch_tick, snapshots: snaps.length, break: brk?.tick ?? null });
  return t;
}

/** Branch: restore a timeline's state at (or just before) `at`, change parameters or seed, run on. */
export async function branch(ws, parentId, { at, params = {}, seed = null, ticks = null, every = null, breakpoint = null, godot = null, ephemeral = false } = {}) {
  const p = loadTimeline(ws, parentId);
  return record(ws, { seed: seed ?? p.seed, params, ticks: ticks ?? Math.max(1, p.end_tick - at), every: every ?? p.every, breakpoint, from: { timeline: parentId, tick: at }, godot, ephemeral });
}

/** Compare two timelines at their common snapshot ticks: hashes and variable differences. */
export function compare(ws, idA, idB) {
  const A = loadTimeline(ws, idA);
  const B = loadTimeline(ws, idB);
  const bt = new Map(B.snaps.map((s) => [s.tick, s]));
  const rows = [];
  let firstDiff = null;
  let lastEqual = null;
  for (const s of A.snaps) {
    const o = bt.get(s.tick);
    if (!o) continue;
    const same = s.hash === o.hash;
    const diffs = {};
    for (const k of Object.keys(s.vars)) if (typeof s.vars[k] === "number" && s.vars[k] !== o.vars[k]) diffs[k] = { a: s.vars[k], b: o.vars[k], diff: +(o.vars[k] - s.vars[k]).toFixed(6) };
    rows.push({ tick: s.tick, same_state: same, diffs });
    if (same && firstDiff === null) lastEqual = s.tick;
    if (!same && firstDiff === null) firstDiff = s.tick;
  }
  const last = rows.at(-1);
  return {
    a: idA,
    b: idB,
    common_snapshots: rows.length,
    identical: rows.length > 0 && firstDiff === null,
    first_divergent_snapshot: firstDiff,
    last_equal_snapshot: lastEqual,
    final: last ? { tick: last.tick, diffs: last.diffs } : null,
    rows,
    note: "Equal hashes mean identical serialized state; differences are measured, not explained (use kie why on a world trace for recorded causes).",
  };
}

/**
 * Exact first divergent tick: rerun both timelines from their last equal snapshot with a
 * snapshot every tick, then compare. Costs two short runs.
 */
export async function firstDivergentTick(ws, idA, idB, { godot = null } = {}) {
  const c = compare(ws, idA, idB);
  if (c.identical) return { identical: true, checked_through: c.final?.tick ?? null };
  if (c.first_divergent_snapshot === null) return { identical: null, note: "no common snapshots" };
  const A = loadTimeline(ws, idA);
  const B = loadTimeline(ws, idB);
  const from = c.last_equal_snapshot ?? Math.max(A.start_tick, B.start_tick);
  const span = c.first_divergent_snapshot - from;
  if (span <= 0) {
    const row = c.rows.find((r) => !r.same_state);
    return { identical: false, first_divergent_tick: c.first_divergent_snapshot, last_equal_tick: null, searched: [from, from], vars_at_divergence: row?.diffs ?? null, note: "The timelines differ already at their first common snapshot (for a branch: the change itself is part of the state)." };
  }
  const ra = await record(ws, { seed: A.seed, params: A.params, ticks: span, every: 1, from: { timeline: idA, tick: from }, godot });
  const rb = await record(ws, { seed: B.seed, params: B.params, ticks: span, every: 1, from: { timeline: idB, tick: from }, godot });
  const fine = compare(ws, ra.id, rb.id);
  for (const id of [ra.id, rb.id]) rmSync(tlDir(ws, id), { recursive: true, force: true });
  return { identical: false, first_divergent_tick: fine.first_divergent_snapshot, last_equal_tick: fine.last_equal_snapshot, searched: [from, c.first_divergent_snapshot], vars_at_divergence: fine.rows.find((r) => !r.same_state)?.diffs ?? null };
}

/** State variables at a tick: exact at snapshot ticks; otherwise replays from the nearest earlier snapshot. */
export async function inspect(ws, id, tick, { godot = null } = {}) {
  const t = loadTimeline(ws, id);
  const exact = t.snaps.find((s) => s.tick === tick && !s.pruned);
  if (exact) return { tick, hash: exact.hash, vars: exact.vars, source: "snapshot" };
  const base = [...t.snaps].reverse().find((s) => s.tick < tick && !s.pruned);
  if (!base) throw new Error(`No snapshot before tick ${tick}`);
  const r = await record(ws, { seed: t.seed, params: t.params, ticks: tick - base.tick, every: tick - base.tick, from: { timeline: id, tick: base.tick }, godot });
  const s = r.snaps.find((x) => x.tick === tick);
  rmSync(tlDir(ws, r.id), { recursive: true, force: true });
  return { tick, hash: s?.hash ?? null, vars: s?.vars ?? null, source: `replayed ${tick - base.tick} tick(s) from snapshot ${base.tick}` };
}

export function removeTimeline(ws, id) {
  rmSync(tlDir(ws, id), { recursive: true, force: true });
  return { removed: id };
}

export function storageUse(ws) {
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else {
        bytes += statSync(join(d, e.name)).size;
        files++;
      }
    }
  };
  if (existsSync(root(ws))) walk(root(ws));
  return { bytes, files };
}
