// Balance Hunter: looks for rules that make a game boring or unfair.
//
// Sweeps every lever of the project's adapter, one at a time, over several worlds, and flags:
//   dead          the setting changes none of the measured outcomes: the choice means nothing
//   no-tradeoff   one setting is best at everything: there is no reason to choose another
//   cliff         a small step flips the outcome: players cannot feel the danger coming
//   hopeless      every world fails at this setting; safe: no world fails at any setting
// Flags are measured over the listed worlds and are questions for a designer, not verdicts.
import { readFileSync, rmSync } from "node:fs";
import { runScenario } from "../sim/sim.mjs";
import { loadAdapter, validateParams } from "../twin/twin.mjs";
import { mean, sd } from "../lab/stats.mjs";
import { currentValue, sweepLevels } from "../causes/levers.mjs";
import { parseCondition } from "../futures/futures.mjs";
import { defaultJobs } from "../causes/causes.mjs";

export async function huntBalance(ws, { seeds = [1, 2, 3, 4], ticks = 720, levels = 5, params = {}, only = null, failure = null, objectives = null, jobs = defaultJobs(), max_runs = 2000, godot = null, log = () => {} } = {}) {
  const a = loadAdapter(ws);
  validateParams(a, params);
  objectives ??= a.objectives ?? a.player_objectives;
  if (!objectives || !Object.keys(objectives).length) throw new Error('balance needs objectives, e.g. {"population":"max","deaths":"min"} (or "objectives" in .kie/twin.json)');
  failure ??= a.failure ?? null;
  const fail = failure ? parseCondition(failure) : null;
  if (!Number.isInteger(levels) || levels < 2 || levels > 25) throw new Error("levels must be an integer from 2 to 25");
  for (const n of only ?? []) if (!a.params[n]) throw new Error(`unknown parameter ${n}`);
  const plan = Object.entries(a.params).filter(([n, s]) => !s.structural && (!only || only.includes(n))).map(([name, spec]) => ({ name, spec, values: sweepLevels(spec, levels) })).filter((p) => p.values.length > 1);
  const total = plan.reduce((s, p) => s + p.values.length, 0) * seeds.length;
  if (total > max_runs) throw new Error(`${total} runs exceed the limit of ${max_runs}`);
  log(`${total} runs: ${plan.length} settings, ${seeds.length} worlds`);
  const t0 = Date.now();
  const M = Object.keys(objectives), findings = [], settings = [];
  for (const { name, spec, values } of plan) {
    const r = await runScenario(ws, { name: `balance-${a.name}`, scene: a.scene, frames: ticks, seeds, params: { ...Object.fromEntries(Object.entries(params).filter(([k]) => k !== name).map(([k, v]) => [k, [v]])), [name]: values }, ...(a.fixed_fps ? { fixed_fps: a.fixed_fps } : {}), timeout_s: a.timeout_s ?? 120 }, { godot, jobs, ephemeral: true });
    const raw = JSON.parse(readFileSync(r.result_file, "utf8")).raw_runs;
    rmSync(r.result_file, { force: true });
    const rows = values.map((value) => {
      const runs = raw.filter((x) => x.params[name] === value);
      const broken = runs.filter((x) => !x.done || x.exit_code !== 0).length;
      const fin = runs.filter((x) => x.done);
      for (const m of M) if (fin.length && typeof fin[0].metrics[m] !== "number") throw new Error(`The run reports no metric "${m}" (reported: ${Object.keys(fin[0].metrics).join(", ")})`);
      return { value, runs: runs.length, broken, failure_rate: fail && fin.length ? fin.filter((x) => fail.test(x.metrics)).length / fin.length : null, outcomes: Object.fromEntries(M.map((m) => { const v = fin.map((x) => x.metrics[m]); return [m, { mean: v.length ? +mean(v).toFixed(4) : null, sd: v.length ? +sd(v).toFixed(4) : null }]; })) };
    });
    settings.push({ name, kind: spec.kind ?? "policy", current: currentValue(spec, params, name), rows });
    const flag = (kind, detail, extra = {}) => findings.push({ kind, setting: name, setting_kind: spec.kind ?? "policy", detail, ...extra });
    if (rows.some((x) => x.broken)) { flag("broken", `${rows.reduce((s, x) => s + x.broken, 0)} run(s) did not finish`); continue; }
    const ms = (m) => rows.map((x) => x.outcomes[m].mean);
    const range = (m) => Math.max(...ms(m)) - Math.min(...ms(m));
    if (M.every((m) => range(m) === 0)) { flag("dead", `${name} changes none of: ${M.join(", ")}`); continue; }
    // A world setting (weather) is not a choice, so "no trade-off" says nothing about it.
    if ((spec.kind ?? "policy") !== "world") {
      const sgn = (m, v) => (objectives[m] === "max" ? v : -v);
      const best = rows.filter((x) => rows.every((y) => M.every((m) => sgn(m, x.outcomes[m].mean) >= sgn(m, y.outcomes[m].mean))));
      if (best.length && best.length < rows.length) flag("no-tradeoff", `${name} = ${best.map((x) => x.value).join(" or ")} is best at everything measured (${M.join(", ")})`, { values: best.map((x) => x.value) });
    }
    if (spec.type === "number" || spec.type === "integer") {
      const steps = new Map(); // one finding per step, listing every outcome that jumps there
      if (rows.length >= 4) for (const m of M) {
        if (!range(m)) continue;
        const noise = Math.max(...rows.map((x) => x.outcomes[m].sd));
        for (let i = 1; i < rows.length; i++) {
          const jump = Math.abs(ms(m)[i] - ms(m)[i - 1]);
          if (jump >= 0.7 * range(m) && jump > 2 * noise) (steps.get(i) ?? steps.set(i, []).get(i)).push({ metric: m, from: ms(m)[i - 1], to: ms(m)[i], share: +(jump / range(m)).toFixed(3) });
        }
      }
      for (const [i, jumps] of steps) flag("cliff", `between ${name} = ${rows[i - 1].value} and ${rows[i].value}: ${jumps.map((j) => `${j.metric} ${j.from} -> ${j.to}`).join(", ")} (one step of ${rows.length - 1}; test inside it with more levels)`, { between: [rows[i - 1].value, rows[i].value], jumps });
    }
    if (fail) {
      const doomed = rows.filter((x) => x.failure_rate === 1);
      if (doomed.length && doomed.length < rows.length) flag("hopeless", `"${failure}" in every world at ${name} = ${doomed.map((x) => x.value).join(", ")}`, { values: doomed.map((x) => x.value) });
    }
  }
  const rates = settings.flatMap((s) => s.rows.map((r) => r.failure_rate)).filter((x) => x !== null);
  const overall = !rates.length ? null : rates.every((x) => x === 0) ? `"${failure}" never happened at any setting: no danger in ${ticks} ticks` : rates.every((x) => x === 1) ? `"${failure}" happened at every setting: no single setting avoids it` : null;
  const order = { broken: 0, "no-tradeoff": 1, cliff: 2, hopeless: 3, dead: 4 };
  findings.sort((x, y) => order[x.kind] - order[y.kind]);
  return {
    schema: "kie-balance/1", seeds, ticks, params, objectives, failure, runs: total, findings, overall, settings,
    limits: [`One setting at a time, ${seeds.length} worlds, ${ticks} ticks: combinations and longer games can differ.`, "\"dead\" means no effect on the measured outcomes here; the setting may matter for something that is not measured."],
    seconds: +((Date.now() - t0) / 1000).toFixed(1),
  };
}

export function renderBalance(r) {
  const L = [`${r.runs} runs, ${r.settings.length} settings, ${r.seeds.length} worlds x ${r.ticks} ticks (${r.seconds}s).`];
  if (r.overall) L.push(r.overall);
  if (!r.findings.length) L.push("No flags.");
  for (const f of r.findings) L.push(`${f.kind.toUpperCase().padEnd(12)} ${f.detail}${f.setting_kind === "world" ? "  [luck, not a choice]" : ""}`);
  for (const x of r.limits) L.push(`LIMIT: ${x}`);
  return L.join("\n");
}
