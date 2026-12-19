// KIE Synthetic Players: run deterministic player policies (implemented by the project's
// runner, selected by an enum parameter in .kie/twin.json) across seeds, aggregate outcomes
// and flag balance anomalies. No model call per decision: policies are code.
import { runScenario } from "../sim/sim.mjs";
import { loadAdapter, validateParams } from "../twin/twin.mjs";

/**
 * opts: param (enum parameter naming the policy, default "policy"), policies (default all),
 * seeds, ticks, params (fixed), objectives: { metric: "max"|"min" }, exploit_policies.
 */
export async function runPlayers(ws, { param = "policy", policies = null, seeds = [1, 2, 3, 4], ticks = 720, params = {}, objectives = null, exploit_policies = ["exploit"], godot = null, jobs } = {}) {
  const a = loadAdapter(ws);
  const spec = a.params[param];
  if (!spec || spec.type !== "enum") throw new Error(`The adapter has no enum parameter "${param}" listing player policies.`);
  const list = policies ?? spec.values;
  for (const p of list) validateParams(a, { [param]: p });
  validateParams(a, params);
  objectives ??= a.player_objectives ?? { treasury: "max", deaths: "min", riots: "min", crises: "min" };
  const r = await runScenario(ws, {
    name: `players-${a.name}`,
    scene: a.scene,
    frames: ticks,
    seeds,
    params: { ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, [v]])), [param]: list },
    ...(a.fixed_fps ? { fixed_fps: a.fixed_fps } : {}),
    timeout_s: a.timeout_s ?? 120,
  }, { godot, jobs });
  const rows = r.groups.map((g) => ({
    policy: g.params[param],
    runs: g.runs,
    failed_runs: g.failed_runs,
    failed_checks: g.failed_asserts.map((x) => x.name),
    outcomes: Object.fromEntries(Object.keys(objectives).map((m) => [m, g.metrics[m] ? { mean: g.metrics[m].mean, sd: g.metrics[m].stddev, min: g.metrics[m].min, max: g.metrics[m].max } : null])),
  }));
  const better = (m, x, y) => (objectives[m] === "max" ? x > y : x < y);
  const atLeast = (m, x, y) => (objectives[m] === "max" ? x >= y : x <= y);
  const anomalies = [];
  // Dominant strategy: at least as good as every other policy on every objective, better on one.
  for (const p of rows) {
    const dominates = rows.filter((q) => q !== p).every((q) => Object.keys(objectives).every((m) => p.outcomes[m] && q.outcomes[m] && atLeast(m, p.outcomes[m].mean, q.outcomes[m].mean)) && Object.keys(objectives).some((m) => better(m, p.outcomes[m].mean, q.outcomes[m].mean)));
    if (dominates && rows.length > 1) anomalies.push({ kind: "dominant-strategy", policy: p.policy, evidence: "measured", detail: `${p.policy} is at least as good as every other policy on ${Object.keys(objectives).join(", ")} (means over ${p.runs} runs)` });
  }
  // Exploit probes that beat every steady policy on the primary objective without losing on the rest.
  const primary = Object.keys(objectives)[0];
  for (const e of rows.filter((x) => exploit_policies.includes(x.policy))) {
    const others = rows.filter((x) => !exploit_policies.includes(x.policy));
    if (others.length && others.every((q) => better(primary, e.outcomes[primary].mean, q.outcomes[primary].mean))) {
      const rest = Object.keys(objectives).slice(1).map((m) => `${m} ${e.outcomes[m].mean.toFixed(1)}`).join(", ");
      anomalies.push({ kind: "exploit", policy: e.policy, evidence: "measured", detail: `${e.policy} beats every steady policy on ${primary} (${e.outcomes[primary].mean.toFixed(1)} vs best steady ${Math.max(...others.map((q) => (objectives[primary] === "max" ? q.outcomes[primary].mean : -q.outcomes[primary].mean))).toFixed(1)}); its other outcomes: ${rest}. Inspect the mechanic it exploits.` });
    }
  }
  for (const p of rows.filter((x) => x.failed_runs || x.failed_checks.length)) anomalies.push({ kind: "failure", policy: p.policy, evidence: "measured", detail: `${p.failed_runs} failed run(s); failed checks: ${[...new Set(p.failed_checks)].join(", ") || "none"}` });
  return { scenario: r.scenario ?? `players-${a.name}`, seeds, ticks, objectives, policies: rows, anomalies, result_file: r.result_file, note: "Outcomes are measured means over the listed seeds; anomalies are flags for a designer, not verdicts." };
}
