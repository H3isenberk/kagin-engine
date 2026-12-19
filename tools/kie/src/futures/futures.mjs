// Parallel Futures: "what happens if I decide A, B or nothing?"
//
// One world is played to a decision point and saved. From that same state every option is then
// played forward many times; each repeat has its own luck (a different random stream), and every
// option meets the SAME set of repeats, so options are compared pair by pair rather than by
// their averages alone. The first repeat keeps the original world's own random stream.
//
// Results are frequencies over the repeats that ran, with intervals; they describe the model, not
// players, and only as far as the horizon.
import { join } from "node:path";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { loadTimeline, record } from "../chronos/chronos.mjs";
import { loadAdapter, runFromSnapshot, validateParams } from "../twin/twin.mjs";
import { mean, paired, sd } from "../lab/stats.mjs";
import { defaultJobs } from "../causes/causes.mjs";

const OPS = { ">": (a, b) => a > b, ">=": (a, b) => a >= b, "<": (a, b) => a < b, "<=": (a, b) => a <= b, "==": (a, b) => a === b, "!=": (a, b) => a !== b };

/** "crises > 0" or "crises > 0 or population < 1000", evaluated on a run's final metrics. No code is run. */
export function parseCondition(text) {
  const any = String(text).split(/\s+or\s+|\|\|/).map((part) => {
    const all = part.split(/\s+and\s+|&&/).map((c) => {
      const m = /^\s*([A-Za-z_]\w*)\s*(>=|<=|==|!=|>|<)\s*(-?\d+(?:\.\d+)?)\s*$/.exec(c);
      if (!m) throw new Error(`Cannot read the condition "${c.trim()}": write metric, comparison, number (for example crises > 0), joined with and / or.`);
      return { metric: m[1], op: m[2], value: Number(m[3]) };
    });
    return all;
  });
  const metrics = [...new Set(any.flat().map((c) => c.metric))];
  return {
    metrics,
    test(values) {
      for (const m of metrics) if (typeof values[m] !== "number") throw new Error(`The run reports no metric "${m}" (reported: ${Object.keys(values).join(", ")})`);
      return any.some((all) => all.every((c) => OPS[c.op](values[c.metric], c.value)));
    },
  };
}

/** Wilson 95% interval of a share: honest for small samples and for 0 of n. */
export function wilson(k, n, z = 1.96) {
  if (!n) return [0, 1];
  const p = k / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n), h = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, +((c - h) / d).toFixed(4)), Math.min(1, +((c + h) / d).toFixed(4))];
}

const quantile = (a, q) => {
  const s = [...a].sort((x, y) => x - y), i = (s.length - 1) * q, lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
};

/**
 * opts: options { name: {param: value} } ("nothing" = no change is added if missing), at (decision
 * tick), ticks (how far to play after it), repeats, seed and params of the original world,
 * timeline (use a recorded timeline instead of recording one), failure (condition on final
 * metrics; default: the adapter's), objectives { metric: "max" | "min" } (default: the adapter's).
 */
export async function runFutures(ws, { options = {}, at = 360, ticks = 720, repeats = 24, seed = 1, params = {}, timeline = null, failure = null, objectives = null, jobs = defaultJobs(), max_runs = 2000, godot = null, log = () => {} } = {}) {
  const a = loadAdapter(ws);
  const names = Object.keys(options);
  if (!names.length) throw new Error('futures needs options, e.g. --options \'{"low tax":{"tax_rate":0.1},"granary off":{"granary":false}}\'');
  for (const [n, c] of Object.entries(options)) {
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error(`option "${n}" must be an object of parameters`);
    validateParams(a, c);
    for (const k of Object.keys(c)) if (a.params[k].structural) throw new Error(`option "${n}": ${k} defines the world and cannot change during a run`);
  }
  const all = Object.values(options).some((c) => !Object.keys(c).length) ? { ...options } : { nothing: {}, ...options };
  if (!Number.isInteger(repeats) || repeats < 2 || repeats > 500) throw new Error("repeats must be an integer from 2 to 500");
  const runs = repeats * Object.keys(all).length;
  if (runs > max_runs) throw new Error(`${runs} runs exceed the limit of ${max_runs}: fewer options or repeats`);
  failure ??= a.failure ?? null;
  const fail = failure ? parseCondition(failure) : null;
  objectives ??= a.objectives ?? a.player_objectives ?? {};
  for (const [m, d] of Object.entries(objectives)) if (d !== "max" && d !== "min") throw new Error(`objective ${m} must be "max" or "min"`);
  const t0 = Date.now();

  const trunk = timeline ? loadTimeline(ws, timeline) : await record(ws, { seed, params, ticks: at, every: at, godot });
  const snap = [...trunk.snaps].reverse().find((s) => s.tick <= at && !s.pruned);
  if (!snap) throw new Error(`Timeline ${trunk.id} has no snapshot at or before tick ${at}`);
  const file = join(ws, ".kie", "chronos", trunk.id, `t${snap.tick}.snapz`);
  if (!existsSync(file)) throw new Error(`Snapshot file missing: ${file}`);
  // Repeat 1 continues the world's own luck; the others are fixed, so a rerun gives the same numbers.
  const seeds = [trunk.seed, ...Array.from({ length: repeats - 1 }, (_, i) => 100003 + trunk.seed * 1000 + i)];
  log(`${runs} futures of ${ticks} ticks from tick ${snap.tick} on ${jobs} workers`);

  const rows = [];
  for (const [name, change] of Object.entries(all)) {
    const r = await runFromSnapshot(ws, { snapshot: file, ticks, seeds, params: change, godot, jobs, ephemeral: true });
    const raw = JSON.parse(readFileSync(r.result_file, "utf8")).raw_runs;
    rmSync(r.result_file, { force: true });
    const bad = raw.filter((x) => !x.done || x.exit_code !== 0);
    if (bad.length) throw new Error(`option "${name}": ${bad.length} run(s) did not finish: ${bad[0].errors[0] ?? `exit code ${bad[0].exit_code}`}`);
    rows.push({ name, change, finals: seeds.map((s) => raw.find((x) => x.seed === s).metrics) });
  }
  const baseRow = rows.find((r) => !Object.keys(r.change).length);
  const shown = [...new Set([...(fail?.metrics ?? []), ...Object.keys(objectives)])];
  for (const m of shown) if (typeof rows[0].finals[0][m] !== "number") throw new Error(`The run reports no metric "${m}" (reported: ${Object.keys(rows[0].finals[0]).join(", ")})`);

  const out = rows.map((r) => {
    const failed = fail ? r.finals.map((f) => fail.test(f)) : null;
    const k = failed?.filter(Boolean).length ?? null;
    const metrics = Object.fromEntries(shown.map((m) => {
      const v = r.finals.map((f) => f[m]);
      const e = { mean: +mean(v).toFixed(4), sd: +sd(v).toFixed(4), p10: +quantile(v, 0.1).toFixed(4), median: +quantile(v, 0.5).toFixed(4), p90: +quantile(v, 0.9).toFixed(4), values: v };
      if (r !== baseRow) {
        const d = paired(baseRow.finals.map((f) => f[m]), v);
        const dir = objectives[m];
        const clear = d.ci95[0] > 0 || d.ci95[1] < 0;
        e.vs_nothing = { mean_diff: d.mean_diff, ci95: d.ci95, verdict: d.diffs.every((x) => x === 0) ? "same" : !dir ? null : !clear ? "unclear" : (d.mean_diff > 0) === (dir === "max") ? "better" : "worse" };
      }
      return [m, e];
    }));
    const o = { option: r.name, change: r.change, failures: k, failure_rate: k === null ? null : +(k / repeats).toFixed(4), failure_ci95: k === null ? null : wilson(k, repeats), metrics };
    if (fail && r !== baseRow) {
      const b = baseRow.finals.map((f) => fail.test(f));
      o.rescued = failed.filter((x, i) => !x && b[i]).length; // same luck: failed without, survived with
      o.doomed = failed.filter((x, i) => x && !b[i]).length;
    }
    if (r !== baseRow) o.changed_nothing = r.finals.every((f, i) => Object.keys(f).every((m) => /(^|_)(us|ms)$/.test(m) || f[m] === baseRow.finals[i][m])) || undefined;
    return o;
  });
  // Dominated: some other option is at least as good on failures and every objective, better on one (means).
  // Every repeat the same? Then luck plays no part, and the intervals say nothing about certainty.
  const fixed = shown.filter((m) => rows.every((r) => r.finals.every((f) => f[m] === r.finals[0][m])));
  const score = (o) => [...(fail ? [-o.failure_rate] : []), ...Object.entries(objectives).map(([m, d]) => (d === "max" ? 1 : -1) * o.metrics[m].mean)];
  for (const o of out) o.dominated_by = out.filter((q) => q !== o && score(q).every((v, i) => v >= score(o)[i]) && score(q).some((v, i) => v > score(o)[i])).map((q) => q.option);
  out.sort((x, y) => (x.failure_rate ?? 0) - (y.failure_rate ?? 0) || x.dominated_by.length - y.dominated_by.length);
  return {
    schema: "kie-futures/1", timeline: trunk.id, seed: trunk.seed, params: trunk.params, decision_tick: snap.tick, ticks, repeats, runs, failure, objectives,
    options: out,
    no_way_out: fail ? out.every((o) => o.failure_rate === 1) : null,
    limits: [
      `Frequencies over ${repeats} repeats of one starting state, ${ticks} ticks ahead; not a forecast for other states or longer times.`,
      ...(fixed.length ? [`Luck changes nothing in ${fixed.join(", ")} here: all ${repeats} repeats of an option gave the same number. They count as one observation, and more repeats add nothing.`] : []),
      "Intervals are 95%. \"unclear\" means the repeats do not separate the option from doing nothing; more repeats can.",
      ...(Object.keys(objectives).length > 1 ? ["Several metrics were compared: an occasional clear difference can still be chance."] : []),
    ],
    jobs, seconds: +((Date.now() - t0) / 1000).toFixed(1),
  };
}

const pct = (x) => `${Math.round(x * 100)}%`;
export function renderFutures(r) {
  const L = [`${r.runs} futures from tick ${r.decision_tick}, ${r.ticks} ticks ahead, ${r.repeats} repeats per option (${r.seconds}s).`];
  for (const o of r.options) {
    L.push(`${o.option}${Object.keys(o.change).length ? ` ${JSON.stringify(o.change)}` : ""}`);
    if (o.failure_rate !== null) L.push(`  "${r.failure}": ${o.failures}/${r.repeats} = ${pct(o.failure_rate)} (95%: ${pct(o.failure_ci95[0])}-${pct(o.failure_ci95[1])})${o.rescued === undefined ? "" : `; against the same luck: ${o.rescued} saved, ${o.doomed} newly lost`}`);
    for (const [m, e] of Object.entries(o.metrics)) L.push(`  ${m}: median ${e.median} (p10 ${e.p10}, p90 ${e.p90})${e.vs_nothing ? `; vs nothing ${e.vs_nothing.mean_diff >= 0 ? "+" : ""}${e.vs_nothing.mean_diff} [${e.vs_nothing.ci95.join(", ")}]${e.vs_nothing.verdict ? ` ${e.vs_nothing.verdict}` : ""}` : ""}`);
    if (o.changed_nothing) { L.push("  CHANGED NOTHING: every repeat ended exactly like doing nothing (the simulation may override this setting)."); continue; }
    if (o.dominated_by.length) L.push(`  worse on everything than: ${o.dominated_by.join(", ")}`);
  }
  if (r.no_way_out) L.push(`NO WAY OUT among these options: every future failed. Try an earlier decision tick.`);
  for (const x of r.limits) L.push(`LIMIT: ${x}`);
  return L.join("\n");
}
