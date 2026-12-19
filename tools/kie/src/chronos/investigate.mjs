// Causal investigation: Chronos + World Observatory + Causality Engine as one workflow.
//
//   1. record a run with a world trace until `condition` first holds (the failure tick)
//   2. read the recorded parent chain of the failure event from the trace
//   3. restore the snapshot before the earliest recorded root cause
//   4. control: replay unchanged from there; it must fail at the same tick (replay validity)
//   5. counterfactual: replay with `change` applied and compare
//   6. optionally repeat failure/no-failure with and without the change on other seeds
//
// The evidence keeps four kinds of statement apart, because they are not equally strong:
//   recorded        parent links the simulation itself wrote into the trace
//   correlations    statistics over series; never evidence of cause
//   counterfactual  what happened in this seed's replay with the change (measured, one world)
//   hypotheses      generalisations nobody has verified
import { branch, compare, record } from "./chronos.mjs";
import { loadTrace, events } from "../world/trace.mjs";
import { why, whySeries } from "../world/causality.mjs";
import { loadAdapter, validateParams } from "../twin/twin.mjs";

const FAILURE_TYPES = ["crisis", "riot", "starvation", "food_shortage"];

export async function investigate(ws, { seed = 1, params = {}, ticks = 1200, every = 30, condition, event = null, change = {}, horizon = 120, restore_at = null, bisect = true, verify_seeds = [], series = "population", godot = null } = {}) {
  if (!condition) throw new Error('investigate needs a condition, e.g. "crises > 0"');
  if (!change || !Object.keys(change).length) throw new Error('investigate needs a change to test, e.g. {"granary": true}');
  // Refuse a bad change before the recording runs, not after it.
  const adapter = loadAdapter(ws);
  validateParams(adapter, params);
  validateParams(adapter, change);
  const steps = [];
  const base = await record(ws, { seed, params, ticks, every, breakpoint: condition, world: true, godot });
  steps.push({ step: "record", timeline: base.id, ticks: [base.start_tick, base.end_tick], snapshots: base.snaps.length });
  if (!base.break) {
    return { schema: "kie-investigation/1", found: false, condition, seed, params, message: `The condition never held in ${ticks} ticks for this seed and these parameters.`, steps };
  }
  const T = base.break.tick;

  // Recorded causes.
  const trace = loadTrace(base.world_traces[0]);
  let target = null, recorded = null;
  for (const type of event ? [event] : FAILURE_TYPES) {
    const found = events(trace, { type, to: T, limit: 1e9 });
    if (!found.total) continue;
    const w = why(trace, { type, to: T });
    if (w.found) { target = type; recorded = w; break; }
  }
  const roots = recorded?.root_causes ?? [];
  const rootTick = roots.length ? Math.min(...roots.map((r) => r.t)) : T;
  // Default: the last snapshot before the earliest recorded root cause. `restore_at` goes further back,
  // for causes the simulation decided earlier than it recorded them.
  const limit = restore_at ?? rootTick - 1;
  const snap = [...base.snaps].reverse().find((s) => s.tick <= limit) ?? base.snaps[0];
  const restoreTick = snap.tick;
  const span = T - restoreTick + horizon;
  steps.push({ step: "trace", failure_tick: T, failure_event: target, earliest_recorded_root_tick: roots.length ? rootTick : null, restore_tick: restoreTick });

  // Control and counterfactual from the same restored state.
  const control = await branch(ws, base.id, { at: restoreTick, ticks: span, breakpoint: condition, godot });
  const alt = await branch(ws, base.id, { at: restoreTick, params: change, ticks: span, breakpoint: condition, godot });
  steps.push({ step: "control", timeline: control.id, failed_at: control.break?.tick ?? null }, { step: "counterfactual", timeline: alt.id, failed_at: alt.break?.tick ?? null });
  const replayValid = control.break?.tick === T;
  const cmp = compare(ws, control.id, alt.id);
  const outcome = !alt.break ? "avoided" : alt.break.tick > T ? "delayed" : alt.break.tick === T ? "unchanged" : "earlier";

  // Point of no return: the latest snapshot from which the change still alters the outcome.
  // Bisection over the recording's snapshots; assumes "later is too late" holds once (it is
  // reported as a measured bracket for this seed, not as a law).
  let noReturn = null;
  const effect = async (tick) => {
    const b = await branch(ws, base.id, { at: tick, params: change, ticks: T - tick + horizon, breakpoint: condition, godot });
    return { tick, failed_at: b.break?.tick ?? null, changes_outcome: (b.break?.tick ?? null) !== T };
  };
  const usable = base.snaps.filter((x) => !x.pruned && x.tick < T).map((x) => x.tick);
  if (bisect && usable.length > 1) {
    const tried = [{ tick: restoreTick, failed_at: alt.break?.tick ?? null, changes_outcome: outcome !== "unchanged" }];
    const at = usable.indexOf(restoreTick);
    let lo = -1, hi = usable.length; // usable[lo] changes the outcome, usable[hi] does not
    if (outcome === "unchanged") { hi = at; const first = await effect(usable[0]); tried.push(first); if (first.changes_outcome) lo = 0; }
    else { lo = at; if (at < usable.length - 1) { const last = await effect(usable.at(-1)); tried.push(last); if (last.changes_outcome) lo = usable.length - 1; else hi = usable.length - 1; } }
    while (lo >= 0 && hi < usable.length && hi - lo > 1 && tried.length < 12) {
      const mid = (lo + hi) >> 1;
      const r = await effect(usable[mid]);
      tried.push(r);
      if (r.changes_outcome) lo = mid; else hi = mid;
    }
    const eff = lo >= 0 ? usable[lo] : null, late = hi < usable.length ? usable[hi] : null;
    noReturn = {
      evidence: "measured by replay, this seed", still_effective_at: eff, too_late_at: late, tried,
      note: eff === null ? "Even from the first snapshot the change does not alter the outcome."
        : late === null ? `The change still alters the outcome when applied at tick ${eff}, the last snapshot before the failure.`
        : `Applying the change at tick ${eff} alters the outcome; at tick ${late} it no longer does.${roots.length && rootTick > late ? ` The earliest recorded root cause (tick ${rootTick}) is later than that, so it is not where this failure was decided.` : ""}`,
    };
    steps.push({ step: "bisect", replays: tried.length - 1, still_effective_at: eff, too_late_at: late });
  }

  // The same question on other seeds, from tick 0 (no restore needed): does the change alter how often it fails?
  const across = [];
  for (const s of verify_seeds.slice(0, 32)) {
    const a = await record(ws, { seed: s, params, ticks: T + horizon, every: T + horizon, breakpoint: condition, godot });
    const b = await record(ws, { seed: s, params: { ...params, ...change }, ticks: T + horizon, every: T + horizon, breakpoint: condition, godot });
    across.push({ seed: s, baseline_failed_at: a.break?.tick ?? null, changed_failed_at: b.break?.tick ?? null });
  }
  let correlations = null;
  try { const ws2 = whySeries(trace, series, { bucket: Math.max(1, every) }); correlations = ws2.statistical; } catch { /* the series is optional */ }

  const failBase = across.filter((x) => x.baseline_failed_at !== null).length, failAlt = across.filter((x) => x.changed_failed_at !== null).length;
  return {
    schema: "kie-investigation/1",
    found: true,
    condition, seed, params, change,
    failure: { tick: T, vars: base.break.vars, event: target },
    recorded: recorded
      ? { evidence: "recorded", note: recorded.note, chain: recorded.chain, root_causes: roots, ancestors: recorded.ancestors, contributing_types: recorded.contributing_types, truncated: recorded.truncated }
      : { evidence: "recorded", chain: [], root_causes: [], note: "The trace holds no failure event with recorded parents before the failure tick; the failure was found from the condition only." },
    correlations: correlations ? { evidence: "statistical", series, ...correlations } : null,
    counterfactual: {
      evidence: "measured in one replayed world (this seed); not a general law",
      restored_at_tick: restoreTick,
      replay_valid: replayValid,
      replay_note: replayValid ? `The unchanged replay failed at tick ${T}, as the recording did.` : `The unchanged replay did NOT fail at tick ${T} (it ${control.break ? `failed at ${control.break.tick}` : "did not fail"}); the counterfactual below is not trustworthy.`,
      outcome,
      control_failed_at: control.break?.tick ?? null,
      changed_failed_at: alt.break?.tick ?? null,
      observed_until_tick: restoreTick + span,
      first_divergent_snapshot: cmp.first_divergent_snapshot ?? null,
      final_differences: cmp.final?.diffs ?? null,
    },
    point_of_no_return: noReturn,
    across_seeds: across.length ? { evidence: `measured on ${across.length} other seeds; small sample`, baseline_failures: failBase, changed_failures: failAlt, runs: across } : null,
    hypotheses: [
      { evidence: "unverified", statement: `${JSON.stringify(change)} ${outcome !== "unchanged" || noReturn?.still_effective_at != null ? "changes whether or when" : "does not change whether"} "${condition}" happens in general${noReturn?.still_effective_at != null && outcome === "unchanged" ? " if applied early enough" : ""}.`, why_unverified: across.length ? `Only ${across.length + 1} seeds were run, one parameter set.` : "Only one seed was replayed. Pass verify_seeds to test more." },
      ...(roots.length ? [{ evidence: "unverified", statement: `The recorded root causes (${[...new Set(roots.map((r) => r.type))].join(", ")}) are the only causes.`, why_unverified: "Only links the simulation recorded as parents are known; unrecorded influences are invisible to the trace." }] : []),
    ],
    timelines: { recording: base.id, control: control.id, counterfactual: alt.id },
    steps,
  };
}

/** A short text rendering of an investigation for people; agents should read the JSON. */
export function renderInvestigation(r) {
  if (!r.found) return r.message;
  const L = [`"${r.condition}" first held at tick ${r.failure.tick} (seed ${r.seed}).`];
  if (r.recorded.chain.length) L.push(`RECORDED chain: ${r.recorded.chain.map((c) => `${c.type}@${c.t}${c.entity ? `(${c.entity})` : ""}`).join(" -> ")}`);
  else L.push(`RECORDED: ${r.recorded.note}`);
  const c = r.counterfactual;
  L.push(`COUNTERFACTUAL (this seed only): restored tick ${c.restored_at_tick}; ${c.replay_note} With ${JSON.stringify(r.change)}: ${c.outcome}${c.changed_failed_at ? ` (failed at ${c.changed_failed_at})` : ` (no failure up to tick ${c.observed_until_tick})`}.`);
  if (r.point_of_no_return) L.push(`POINT OF NO RETURN (replays, this seed): ${r.point_of_no_return.note}`);
  if (r.across_seeds) L.push(`ACROSS ${r.across_seeds.runs.length} OTHER SEEDS: baseline failed in ${r.across_seeds.baseline_failures}, changed in ${r.across_seeds.changed_failures}.`);
  if (r.correlations) L.push(`CORRELATIONS (not causes): see correlations in the JSON.`);
  for (const h of r.hypotheses) L.push(`UNVERIFIED: ${h.statement} ${h.why_unverified}`);
  return L.join("\n");
}
