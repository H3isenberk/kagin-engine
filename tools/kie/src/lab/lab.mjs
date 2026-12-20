// KIE Research Lab: controlled, budgeted, reproducible experiments over a simulation.
// An agent (or person) writes the experiment; local software runs it and reports evidence.
// No model calls happen here, and nothing recursive: one experiment = a bounded set of runs.
//
// .kie/experiments/<name>.json:
// {
//   "name": "granary-vs-famine",
//   "question": "Does the granary institution reduce famine deaths?",
//   "hypothesis": { "statement": "...", "metric": "deaths", "direction": "decrease",
//                   "control": { "granary": false }, "treatment": { "granary": true },
//                   "min_relative_effect": 0.2, "alpha": 0.05 },
//   "base": { "scene": "res://sim/realm/realm_runner.tscn", "frames": 720, "params": { "drought_chance": 0.006 } },
//   "snapshot": null,                       // or a Digital Twin snapshot path to start from
//   "seeds": [1,2,3,4,5,6,7,8],
//   "variables": { "drought_chance": [0.003, 0.006, 0.01] },   // conditions the hypothesis must hold across
//   "success": [ { "metric": "population", "agg": "mean", "op": ">", "value": 0 } ],
//   "failure": [ { "metric": "crises", "agg": "mean", "op": ">", "value": 10, "arm": "treatment" } ],
//   "budget": { "max_runs": 200, "max_seconds": 600 }
// }
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { recordEpisode, recordHistory } from "../knowledge/knowledge.mjs";
import { runOnce, resolveGodot, requireGodot, checkRunTarget } from "../sim/sim.mjs";
import { mean, paired } from "./stats.mjs";

const OPS = { ">": (a, b) => a > b, ">=": (a, b) => a >= b, "<": (a, b) => a < b, "<=": (a, b) => a <= b, "==": (a, b) => a === b };

export function loadExperiment(workspace, nameOrPath) {
  if (nameOrPath && typeof nameOrPath === "object") return structuredClone(nameOrPath);
  const p = existsSync(nameOrPath) ? nameOrPath : join(workspace, ".kie", "experiments", `${String(nameOrPath).replace(/\.json$/, "")}.json`);
  if (!existsSync(p)) throw new Error(`No experiment ${nameOrPath}`);
  return JSON.parse(readFileSync(p, "utf8"));
}

export function validateExperiment(x) {
  const e = [];
  if (!x.name) e.push("name");
  if (!x.question) e.push("question");
  const h = x.hypothesis ?? {};
  if (!h.metric) e.push("hypothesis.metric");
  if (!["increase", "decrease"].includes(h.direction)) e.push('hypothesis.direction must be "increase" or "decrease"');
  if (!h.control || !h.treatment) e.push("hypothesis.control and hypothesis.treatment");
  if (!x.base?.scene && !x.base?.script) e.push("base.scene");
  if (!Array.isArray(x.seeds) || x.seeds.length < 2) e.push("seeds (at least 2, for statistics)");
  if (!x.budget?.max_runs) e.push("budget.max_runs");
  if (e.length) throw new Error(`Invalid experiment: missing or wrong ${e.join(", ")}`);
}

function grid(vars = {}) {
  let out = [{}];
  for (const [k, vals] of Object.entries(vars)) out = out.flatMap((c) => vals.map((v) => ({ ...c, [k]: v })));
  return out;
}

function checkConds(conds, arm, metricsByArm) {
  const res = [];
  for (const c of conds ?? []) {
    for (const a of c.arm ? [c.arm] : ["control", "treatment"]) {
      if (a !== arm) continue;
      const vals = metricsByArm.map((m) => m[c.metric]).filter((v) => typeof v === "number");
      if (!vals.length) {
        res.push({ ...c, arm: a, actual: null, met: false, note: "metric missing" });
        continue;
      }
      const agg = { mean: mean(vals), min: Math.min(...vals), max: Math.max(...vals) }[c.agg ?? "mean"];
      res.push({ ...c, arm: a, actual: +agg.toFixed(6), met: OPS[c.op](agg, c.value) });
    }
  }
  return res;
}

/** Run an experiment within its budget. Returns a machine-readable report (also written to disk). */
export async function runExperiment(workspace, nameOrPath, { godot = null, jobs = 2, log = () => {} } = {}) {
  workspace = resolve(workspace);
  const x = loadExperiment(workspace, nameOrPath);
  validateExperiment(x);
  const exe = requireGodot(godot ?? resolveGodot(workspace));
  const projectDir = checkRunTarget(workspace, { project: x.base.project, scene: x.base.scene, script: x.base.script, frames: x.base.frames, timeout_s: x.base.timeout_s });
  const h = x.hypothesis;
  const alpha = h.alpha ?? 0.05;
  const conditions = grid(x.variables);
  const plannedRuns = conditions.length * 2 * x.seeds.length;
  const maxRuns = x.budget.max_runs;
  const deadline = Date.now() + (x.budget.max_seconds ?? 600) * 1000;
  const scenario = { name: x.name, scene: x.base.scene, script: x.base.script, frames: x.base.frames ?? 600, fixed_fps: x.base.fixed_fps, timeout_s: x.base.timeout_s ?? 120 };
  const extra = x.snapshot ? [`--kie-snapshot-in=${resolve(workspace, x.snapshot)}`] : [];

  let runsDone = 0;
  let budgetHit = null;
  const results = [];
  const started = Date.now();
  for (const cond of conditions) {
    if (runsDone + 2 * x.seeds.length > maxRuns) {
      budgetHit = `max_runs ${maxRuns} reached before condition ${JSON.stringify(cond)}`;
      break;
    }
    if (Date.now() > deadline) {
      budgetHit = `max_seconds ${x.budget.max_seconds} reached before condition ${JSON.stringify(cond)}`;
      break;
    }
    const arms = {};
    for (const arm of ["control", "treatment"]) {
      const params = { ...(x.base.params ?? {}), ...cond, ...h[arm] };
      const tasks = x.seeds.map((seed) => () => runOnce({ godot: exe, projectDir, scenario, seed, params, extraArgs: extra }));
      const out = [];
      for (let i = 0; i < tasks.length; i += jobs) out.push(...(await Promise.all(tasks.slice(i, i + jobs).map((t) => t()))));
      runsDone += out.length;
      arms[arm] = { params, runs: out };
    }
    const failedRuns = [...arms.control.runs, ...arms.treatment.runs].filter((r) => r.exit_code !== 0 || !r.done || r.timed_out);
    const c = arms.control.runs.map((r) => r.metrics[h.metric]);
    const t = arms.treatment.runs.map((r) => r.metrics[h.metric]);
    const valid = c.every((v) => typeof v === "number") && t.every((v) => typeof v === "number");
    const st = valid ? paired(c, t, { seed: 7 }) : null;
    const wanted = h.direction === "decrease" ? -1 : 1;
    let verdict = "inconclusive";
    if (!valid || failedRuns.length) verdict = "invalid (runs failed)";
    else if (st.p_value !== null && st.p_value < alpha && Math.sign(st.mean_diff) === wanted && Math.abs(st.relative_diff ?? Infinity) >= (h.min_relative_effect ?? 0)) verdict = "supported";
    else if (st.p_value !== null && st.p_value < alpha && Math.sign(st.mean_diff) === -wanted) verdict = "contradicted";
    // Counterexamples: seeds where the paired difference goes the wrong way.
    const counter = st ? x.seeds.map((seed, i) => ({ seed, control: c[i], treatment: t[i], diff: st.diffs[i] })).filter((d) => Math.sign(d.diff) !== wanted && d.diff !== 0) : [];
    const success = checkConds(x.success, "treatment", arms.treatment.runs.map((r) => r.metrics)).concat(checkConds(x.success, "control", arms.control.runs.map((r) => r.metrics)));
    const failure = checkConds(x.failure, "treatment", arms.treatment.runs.map((r) => r.metrics)).concat(checkConds(x.failure, "control", arms.control.runs.map((r) => r.metrics)));
    const allMetrics = [...new Set(arms.control.runs.flatMap((r) => Object.keys(r.metrics)))];
    const side = Object.fromEntries(allMetrics.filter((m) => m !== h.metric).map((m) => {
      const a = arms.control.runs.map((r) => r.metrics[m]);
      const b = arms.treatment.runs.map((r) => r.metrics[m]);
      return [m, { control_mean: +mean(a).toFixed(6), treatment_mean: +mean(b).toFixed(6) }];
    }));
    results.push({ condition: cond, verdict, stats: st ? { ...st, diffs: undefined } : null, counterexamples: counter, success, failure_conditions: failure, other_metrics: side, failed_runs: failedRuns.map((r) => ({ seed: r.seed, errors: r.errors.slice(0, 3) })) });
    log(`${JSON.stringify(cond)}: ${verdict}${st ? ` (diff ${st.mean_diff}, p ${st.p_value})` : ""}`);
  }

  // Sensitivity: how much the hypothesis metric moves across each variable, per arm.
  const sensitivity = {};
  for (const v of Object.keys(x.variables ?? {})) {
    const rows = results.map((r) => ({ value: r.condition[v], control: r.stats?.control_mean, treatment: r.stats?.treatment_mean, effect: r.stats?.mean_diff }));
    const eff = rows.map((r) => r.effect).filter((e) => typeof e === "number");
    sensitivity[v] = { rows, effect_range: eff.length ? [Math.min(...eff), Math.max(...eff)] : null };
  }
  const verdicts = results.map((r) => r.verdict);
  const overall =
    budgetHit && results.length < conditions.length ? (verdicts.every((v) => v === "supported") && verdicts.length ? "supported in the conditions run (budget stopped the rest)" : "incomplete (budget)")
    : verdicts.every((v) => v === "supported") ? "supported in every condition"
    : verdicts.some((v) => v === "contradicted") ? "contradicted in at least one condition"
    : verdicts.some((v) => v === "supported") ? "supported in some conditions only"
    : "not supported (inconclusive)";
  const failureTriggered = results.flatMap((r) => r.failure_conditions.filter((f) => f.met).map((f) => ({ condition: r.condition, ...f })));
  const report = {
    schema: "kie-experiment-report/1",
    experiment: x.name,
    question: x.question,
    hypothesis: h,
    evidence: "measured: every number comes from simulation runs listed below; conclusions apply to this model and these conditions only",
    overall,
    failure_conditions_triggered: failureTriggered,
    conditions: results,
    sensitivity,
    budget: { planned_runs: plannedRuns, runs_done: runsDone, max_runs: maxRuns, seconds: +((Date.now() - started) / 1000).toFixed(1), stopped: budgetHit },
    reproduce: { experiment: x, godot: exe },
    created: new Date().toISOString(),
  };
  const dir = join(workspace, ".kie", "lab", `${x.name}-${report.created.replace(/[:.]/g, "-")}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 1));
  writeFileSync(join(dir, "report.md"), renderReport(report));
  report.report_dir = dir;
  recordHistory(workspace, { kind: "experiment", name: x.name, overall, runs: runsDone, dir: relative(workspace, dir) });
  recordEpisode(workspace, { kind: overall === "contradicted" ? "failed-approach" : "episode", title: `Experiment ${x.name}: ${overall}`, body: `Hypothesis: ${x.hypothesis ?? x.name}. Verdict ${overall} after ${runsDone} runs. Report: ${relative(workspace, dir)}/report.md. Statistical evidence only; not an established causal fact.`, evidence: [`experiment:${relative(workspace, dir)}`], tags: ["experiment"] });
  return report;
}

export function renderReport(r) {
  const L = [`# Experiment: ${r.experiment}`, "", `**Question:** ${r.question}`, "", `**Hypothesis:** ${r.hypothesis.statement ?? ""} (${r.hypothesis.metric} should ${r.hypothesis.direction}; control ${JSON.stringify(r.hypothesis.control)} vs treatment ${JSON.stringify(r.hypothesis.treatment)})`, "", `**Result:** ${r.overall}`, "", `Evidence: ${r.evidence}.`, ""];
  L.push("| Condition | Control mean | Treatment mean | Diff | 95% CI | p | d | Verdict | Counterexamples |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const c of r.conditions) {
    const s = c.stats ?? {};
    L.push(`| ${JSON.stringify(c.condition)} | ${s.control_mean ?? "-"} | ${s.treatment_mean ?? "-"} | ${s.mean_diff ?? "-"} | ${s.ci95 ? s.ci95.join(" to ") : "-"} | ${s.p_value ?? "-"} | ${s.cohens_d ?? "-"} | ${c.verdict} | ${c.counterexamples.length ? c.counterexamples.map((x) => `seed ${x.seed}`).join(", ") : "none"} |`);
  }
  if (r.failure_conditions_triggered.length) L.push("", "**Failure conditions triggered:**", ...r.failure_conditions_triggered.map((f) => `- ${JSON.stringify(f.condition)} ${f.arm}: ${f.agg ?? "mean"}(${f.metric}) ${f.op} ${f.value} (actual ${f.actual})`));
  L.push("", `Runs: ${r.budget.runs_done} of ${r.budget.planned_runs} planned (budget ${r.budget.max_runs}), ${r.budget.seconds} s.${r.budget.stopped ? ` Stopped: ${r.budget.stopped}.` : ""}`);
  return L.join("\n") + "\n";
}

export function listExperiments(workspace) {
  const d = join(workspace, ".kie", "experiments");
  return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")) : [];
}
