// Cause Finder: "why did this go wrong, what would have prevented it, and until when?"
//
// kie_investigate tests ONE change that somebody already suspects. The Cause Finder needs no
// suspicion: it finds the failure, then tries every lever the project's adapter declares, each
// in its own replay of the same world, and ranks them by what they did to the failure.
//
//   1. record the run until the failure condition holds (world trace + snapshots)
//   2. restore an early snapshot and replay unchanged: it must fail at the same tick
//   3. replay once per lever; classify: avoided / delayed / unchanged / earlier / inert
//   4. for the best levers: the smallest change that is still enough, and the effect of the same
//      change when it comes later (the last tick at which it still prevents the failure)
//   5. optionally test the best levers on other seeds
//
// What this shows: in this world, changing X prevented the failure. That is an experiment, not a
// correlation. What it does not show: that X is the only cause, that two levers together behave
// like each alone, or that it holds in other worlds (step 5 samples that).
import { loadTrace, events } from "../world/trace.mjs";
import { why } from "../world/causality.mjs";
import { branch, record, removeTimeline } from "../chronos/chronos.mjs";
import { loadAdapter, validateParams } from "../twin/twin.mjs";
import { pool } from "../sim/sim.mjs";
import { availableParallelism } from "node:os";
import { autoLevers, currentValue, leverLabel, midpoint } from "./levers.mjs";

export const defaultJobs = () => Math.max(1, Math.min(6, Math.floor(availableParallelism() / 2)));
/** A player's choice first, then one-off help (shows what was missing), luck last. */
const KIND = { policy: 0, help: 1, world: 2 };
export const kindNote = { help: "one-off help, shows what was missing", world: "luck, not a choice" };
const RANK = { avoided: 0, delayed: 1, unchanged: 2, inert: 3, earlier: 4, broken: 5 };

/**
 * opts: condition (default: the adapter's "failure"), seed, params, ticks, every, horizon (ticks
 * watched after the original failure), at (restore tick; default: the last snapshot before the
 * earliest recorded root cause, at most half-way to the failure), levers (parameter names),
 * top (levers analysed in depth), verify_seeds, jobs, max_replays.
 */
export async function findCauses(ws, { condition = null, seed = 1, params = {}, ticks = 3000, every = 30, horizon = null, at = null, levers = null, top = 3, verify_seeds = [], jobs = defaultJobs(), max_replays = 200, godot = null, log = () => {} } = {}) {
  const adapter = loadAdapter(ws);
  condition ??= adapter.failure ?? null;
  if (!condition) throw new Error('causes needs a failure condition, e.g. --break "crises > 0" (or "failure" in .kie/twin.json)');
  validateParams(adapter, params);
  for (const n of levers ?? []) if (!adapter.params[n]) throw new Error(`unknown lever ${n} (allowed: ${Object.keys(adapter.params).join(", ")})`);
  const t0 = Date.now();
  let replays = 0;
  const base = await record(ws, { seed, params, ticks, every, breakpoint: condition, world: true, godot });
  if (!base.break) return { schema: "kie-causes/1", found: false, condition, seed, params, ticks, timeline: base.id, trace: base.world_traces[0] ?? null, message: `"${condition}" never held in ${ticks} ticks (seed ${seed}).` };
  const T = base.break.tick;
  horizon ??= Math.max(120, Math.round(T / 2));

  // What the simulation itself recorded as causes: the last event before the failure with parents.
  const trace = base.world_traces[0] ? loadTrace(base.world_traces[0]) : null;
  let recorded = null;
  if (trace) {
    const last = events(trace, { from: T - every, to: T, limit: 1e9 }).events.filter((e) => e.r === "event" && e.parents?.length).at(-1);
    if (last) recorded = why(trace, last.id);
  }
  const roots = recorded?.root_causes ?? [];
  const usable = base.snaps.filter((s) => !s.pruned && s.tick < T).map((s) => s.tick);
  if (!usable.length) throw new Error(`No snapshot before the failure at tick ${T}: use a smaller --every (now ${every}).`);
  const limit = at ?? Math.min(roots.length ? Math.min(...roots.map((r) => r.t)) - 1 : T, Math.floor(T / 2));
  const start = [...usable].reverse().find((t) => t <= limit) ?? usable[0];
  const until = T + horizon;

  const replay = async (change, from = start) => {
    if (replays >= max_replays) return { skipped: true };
    replays++;
    const b = await branch(ws, base.id, { at: from, params: change, ticks: until - from, every, breakpoint: condition, godot, ephemeral: true });
    // A run that crashed shows no failure either. It must never count as "avoided".
    const broken = !b.break && b.snaps.at(-1)?.tick !== until ? "it stopped before the end" : b.errors.find((e) => /^SCRIPT ERROR/.test(e)) ?? null;
    const r = { broken, failed_at: b.break?.tick ?? null, snaps: b.snaps, vars: b.break?.vars ?? b.snaps.at(-1)?.vars ?? null, errors: b.errors };
    removeTimeline(ws, b.id);
    return r;
  };
    log(`failure at tick ${T}; replaying from tick ${start}`);
    const control = await replay({});
    const valid = control.failed_at === T && !control.broken;
    const classify = (r) => {
      if (r.broken) return "broken";
      if (r.failed_at === null) return "avoided";
      if (r.failed_at > T) return "delayed";
      if (r.failed_at < T) return "earlier";
      const same = r.snaps.length === control.snaps.length && r.snaps.every((s, i) => s.hash === control.snaps[i].hash);
      return same ? "inert" : "unchanged";
    };

    const list = autoLevers(adapter, params, { only: levers });
    log(`testing ${list.length} levers on ${jobs} workers`);
    const tested = (await pool(list.map((l) => async () => ({ l, r: await replay(l.change) })), jobs)).filter((x) => !x.r.skipped).map(({ l, r }) => ({
      ...l, label: leverLabel(l), outcome: classify(r), failed_at: r.failed_at, ticks_gained: (r.failed_at ?? until) - T, end_vars: r.vars, errors: r.broken ? [r.broken] : r.errors?.length ? r.errors : undefined,
    }));
    tested.sort((a, b) => RANK[a.outcome] - RANK[b.outcome] || b.ticks_gained - a.ticks_gained || KIND[a.kind] - KIND[b.kind] || a.label.localeCompare(b.label));

    // In depth, for the best levers (one per parameter; a player's choices before luck).
    const working = tested.filter((l) => l.outcome === "avoided" || l.outcome === "delayed");
    const pick = [];
    for (const l of [...working].sort((a, b) => RANK[a.outcome] - RANK[b.outcome] || KIND[a.kind] - KIND[b.kind] || b.ticks_gained - a.ticks_gained)) if (pick.length < top && !pick.some((p) => p.param === l.param)) pick.push(l);
    const deep = await Promise.all(pick.map(async (l) => {
      const spec = adapter.params[l.param];
      const helps = (r) => !r.broken && r.outcome !== "broken" && (l.outcome === "avoided" ? r.failed_at === null : r.failed_at === null || r.failed_at > T);
      // The smallest change that still gives the same outcome (bisection; assumes more is not worse).
      let enough = null;
      const cur = currentValue(spec, params, l.param);
      if (typeof l.to === "number" && typeof cur === "number") {
        let no = cur, yes = l.to;
        for (let i = 0; i < 6; i++) {
          const mid = midpoint(no, yes, spec);
          if (mid === no || mid === yes) break;
          const r = await replay({ [l.param]: mid });
          if (r.skipped) break;
          if (helps(r)) yes = mid; else no = mid;
        }
        enough = { value: yes, not_enough: no, evidence: "bisection by replay, this seed; assumes that more of the change is not worse" };
      }
      // The same change applied later: how long does it still help?
      const later = usable.filter((t) => t >= start);
      const step = Math.max(1, Math.ceil((later.length - 1) / 7));
      const curve = [{ tick: start, failed_at: l.failed_at, outcome: l.outcome }];
      const probe = async (t) => { const r = await replay(l.change, t); if (!r.skipped) curve.push({ tick: t, failed_at: r.failed_at, outcome: r.broken ? "broken" : r.failed_at === null ? "avoided" : r.failed_at > T ? "delayed" : r.failed_at < T ? "earlier" : "unchanged" }); };
      const grid = later.filter((t, i) => i > 0 && (i % step === 0 || i === later.length - 1));
      await pool(grid.map((t) => () => probe(t)), jobs);
      const works = (c) => helps(c);
      const sort = () => curve.sort((a, b) => a.tick - b.tick);
      for (let i = 0; i < 6; i++) { // Narrow the bracket to neighbouring snapshots.
        sort();
        const k = curve.findLastIndex(works);
        if (k < 0 || k === curve.length - 1) break;
        const between = later.filter((t) => t > curve[k].tick && t < curve[k + 1].tick);
        if (!between.length) break;
        const before = curve.length;
        await probe(between[between.length >> 1]);
        if (curve.length === before) break;
      }
      sort();
      const lastOk = curve.findLast(works) ?? null;
      const tooLate = lastOk ? curve.find((c) => c.tick > lastOk.tick) ?? null : curve[0];
      const firstBad = curve.find((c) => !works(c));
      return {
        param: l.param, label: l.label, outcome: l.outcome, smallest_change: enough,
        last_chance: { still_works_at: lastOk?.tick ?? null, too_late_at: tooLate?.tick ?? null, monotone: !firstBad || !lastOk || firstBad.tick > lastOk.tick },
        effect_by_start: curve,
      };
    }));

    // Other worlds: the same lever from the start of the run.
    const across = [];
    if (verify_seeds.length && pick.length) {
      const seeds = verify_seeds.slice(0, 32);
      const run = async (s, change) => {
        replays++;
        const t = await record(ws, { seed: s, params: { ...params, ...change }, ticks: until, every: until, breakpoint: condition, godot, ephemeral: true });
        removeTimeline(ws, t.id);
        return t.break?.tick ?? null;
      };
      const jobsList = [{}, ...pick.map((p) => p.change)].flatMap((c, i) => seeds.map((s) => async () => ({ i, s, t: await run(s, c) })));
      const res = await pool(jobsList, jobs);
      const of = (i) => seeds.map((s) => res.find((x) => x.i === i && x.s === s).t);
      const fails = (a) => a.filter((t) => t !== null).length;
      const b0 = of(0);
      pick.forEach((p, i) => across.push({ param: p.param, label: p.label, seeds, baseline_failures: fails(b0), changed_failures: fails(of(i + 1)), baseline_failed_at: b0, changed_failed_at: of(i + 1) }));
    }
    const result = {
      schema: "kie-causes/1", found: true, condition, seed, params,
      failure: { tick: T, vars: base.break.vars },
      replay: { from_tick: start, watched_until: until, valid, control_failed_at: control.failed_at },
      levers: tested, details: deep,
      untested: Object.entries(adapter.params).filter(([, s]) => s.structural).map(([k]) => k),
      recorded: recorded ? { evidence: "recorded by the simulation", chain: recorded.chain, root_causes: roots, contributing_types: recorded.contributing_types } : null,
      other_seeds: across.length ? across : null,
      limits: [
        "Each lever was tried alone: combinations can behave differently.",
        `Only levers declared in .kie/twin.json were tried (${[...new Set(list.map((l) => l.param))].join(", ")}). A cause without a lever cannot be found.`,
        `"avoided" means: no failure up to tick ${until}.`,
        ...(verify_seeds.length ? [] : ["Measured in one world (one seed). Pass verify seeds to test others."]),
      ],
      timeline: base.id, trace: base.world_traces[0] ?? null, replays, jobs, seconds: +((Date.now() - t0) / 1000).toFixed(1),
    };
    if (!valid) result.limits.unshift("The unchanged replay did NOT fail at the same tick: the simulation does not restore its state exactly, so nothing below can be trusted.");
    return result;
}

const word = { avoided: "prevents it", delayed: "delays it", unchanged: "no difference to the failure", earlier: "makes it come earlier", inert: "had no effect at all", broken: "breaks the game" };

/** A recorded chain with runs of the same event type folded: "drought@300 -> poor_harvest x22 (330-620)". */
export function foldChain(chain) {
  const out = [];
  for (const c of chain) {
    const last = out.at(-1);
    if (last?.type === c.type) { last.count++; last.to = c.t; } else out.push({ type: c.type, entity: c.entity ?? null, from: c.t, to: c.t, count: 1 });
  }
  return out;
}
const shortChain = (chain) => foldChain(chain).map((c) => (c.count === 1 ? `${c.type}@${c.from}` : `${c.type} x${c.count} (${c.from}-${c.to})`)).join(" -> ");

export function renderCauses(r) {
  if (!r.found) return r.message;
  const L = [`FAILURE: "${r.condition}" first held at tick ${r.failure.tick} (seed ${r.seed}).`];
  if (!r.replay.valid) L.push("WARNING: the unchanged replay failed at a different tick; do not trust the rest.");
  L.push(`TESTED: ${r.levers.length} single changes from tick ${r.replay.from_tick} (${r.replays} replays, ${r.seconds}s).`);
  for (const l of r.levers.filter((x) => !["inert", "unchanged", "broken"].includes(x.outcome))) L.push(`  ${l.outcome.padEnd(8)} ${l.label}${kindNote[l.kind] ? `  [${kindNote[l.kind]}]` : ""}${l.failed_at === null ? "" : `  (failure at ${l.failed_at}, ${l.ticks_gained > 0 ? "+" : ""}${l.ticks_gained})`}`);
  const none = r.levers.filter((x) => x.outcome === "inert" || x.outcome === "unchanged");
  if (none.length) L.push(`  no difference: ${none.map((l) => l.label).join("; ")}`);
  for (const l of r.levers.filter((x) => x.outcome === "broken")) L.push(`  BREAKS THE GAME  ${l.label}: ${l.errors[0]}`);
  for (const d of r.details) {
    const c = d.last_chance;
    L.push(`${d.label}: ${word[d.outcome]}.${d.smallest_change ? ` Enough: ${d.smallest_change.value} (${d.smallest_change.not_enough} is not).` : ""} ${c.still_works_at === null ? "" : c.too_late_at === null ? `Still works at tick ${c.still_works_at}, the last snapshot before the failure.` : `Last chance: works at tick ${c.still_works_at}, too late at ${c.too_late_at}.`}${c.monotone ? "" : " (Some earlier start times did not work: the effect is not steady.)"}`);
  }
  if (!r.details.length) L.push("No single lever prevented or delayed the failure.");
  for (const a of r.other_seeds ?? []) L.push(`OTHER WORLDS, ${a.label}: failures ${a.baseline_failures}/${a.seeds.length} without, ${a.changed_failures}/${a.seeds.length} with the change.`);
  if (r.recorded?.chain.length) L.push(`RECORDED CHAIN: ${shortChain(r.recorded.chain)}`);
  for (const x of r.limits) L.push(`LIMIT: ${x}`);
  return L.join("\n");
}

