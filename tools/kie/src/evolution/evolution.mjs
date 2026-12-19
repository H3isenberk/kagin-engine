// KIE Evolution: local, evidence-based workflow policy recommendations from the project's
// own history (.kie/history.jsonl): task outcomes by class, context budget, skills and
// models; gate failures; repeated failures. No model calls, no weight training. Every
// recommendation states its sample size; below the minimum it says "insufficient data".
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readHistory } from "../knowledge/knowledge.mjs";

const MIN_N = 3;

const rate = (xs) => (xs.length ? xs.filter((x) => x.status === "done").length / xs.length : null);

/** Wilson lower bound: a cautious success rate that accounts for small samples. */
export function wilsonLower(successes, n, z = 1.64) {
  if (!n) return 0;
  const p = successes / n;
  const d = 1 + (z * z) / n;
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
}

function best(groups) {
  const scored = Object.entries(groups)
    .filter(([, xs]) => xs.length >= MIN_N)
    .map(([k, xs]) => ({ key: k, n: xs.length, success: rate(xs), lower: wilsonLower(xs.filter((x) => x.status === "done").length, xs.length) }))
    .sort((a, b) => b.lower - a.lower);
  return scored;
}

const groupBy = (xs, f) => xs.reduce((m, x) => {
  for (const k of [].concat(f(x) ?? [])) (m[k] ??= []).push(x);
  return m;
}, {});

/** Summarise history into per-class statistics. */
export function analyse(root, { limit = 5000 } = {}) {
  const tasks = readHistory(root, { kind: "task", limit }).filter((t) => t.status === "done" || t.status === "failed");
  const byClass = groupBy(tasks, (t) => t.class ?? "general");
  const classes = {};
  for (const [c, xs] of Object.entries(byClass)) {
    classes[c] = {
      n: xs.length,
      success_rate: rate(xs),
      mean_rounds: +(xs.reduce((s, x) => s + (x.rounds ?? 0), 0) / xs.length).toFixed(2),
      by_budget: best(groupBy(xs, (x) => String(x.context_budget ?? 8000))),
      by_skill: best(groupBy(xs, (x) => (x.skills?.length ? x.skills : ["(none)"]))),
      by_model: best(groupBy(xs, (x) => x.coder_model ?? "(default)")),
      failed_gates: Object.fromEntries(Object.entries(groupBy(xs.filter((x) => x.failed_gate), (x) => x.failed_gate)).map(([k, v]) => [k, v.length])),
    };
  }
  // Repeated failures: the same failure reason (normalised) seen more than once.
  const reasons = groupBy(tasks.filter((t) => t.status === "failed" && t.reason), (t) => String(t.reason).replace(/\d+/g, "#").slice(0, 80));
  const repeated = Object.entries(reasons).filter(([, v]) => v.length > 1).map(([reason, v]) => ({ reason, count: v.length, last_task: v.at(-1).task }));
  const sims = readHistory(root, { kind: "simulation", limit });
  return { tasks: tasks.length, classes, repeated_failures: repeated, simulations: { runs: sims.length, failed: sims.filter((s) => s.ok === false).length } };
}

/** Recommendations for a task class. Defaults hold until there is enough evidence. */
export function recommend(root, { class: cls = "general" } = {}) {
  const a = analyse(root);
  const c = a.classes[cls];
  const pol = readPolicy(root);
  const out = { class: cls, evidence_tasks: c?.n ?? 0, minimum_sample: MIN_N };
  const pick = (list, label, fallback) => {
    if (pol.overrides?.[cls]?.[label] !== undefined) return { value: pol.overrides[cls][label], basis: "set by a person in .kie/evolution.json" };
    if (!list?.length) return { value: fallback, basis: `default (insufficient data: fewer than ${MIN_N} finished tasks per option)` };
    const top = list[0];
    return { value: label === "context_budget" ? +top.key : top.key, basis: `${Math.round(top.success * 100)}% success over ${top.n} tasks (cautious estimate ${Math.round(top.lower * 100)}%)`, alternatives: list.slice(1, 3).map((x) => ({ value: x.key, n: x.n, success: +x.success.toFixed(2) })) };
  };
  out.context_budget = pick(c?.by_budget, "context_budget", 8000);
  out.skill = pick(c?.by_skill?.filter((x) => x.key !== "(none)"), "skill", null);
  out.coder_model = pick(c?.by_model, "coder_model", null);
  out.coder_model.note = "Only models you already configured are compared; KIE never changes provider settings or limits.";
  const gates = c?.failed_gates ?? {};
  out.testing = gates.tests >= 2 ? { value: "run the related tests (kie impact) before review", basis: `${gates.tests} tasks of this class failed the test gate` } : gates.simulation >= 2 ? { value: "run the affected simulation baselines before review", basis: `${gates.simulation} failed the simulation gate` } : { value: "default gates", basis: "no repeated gate failures" };
  out.repeated_failures = a.repeated_failures.slice(0, 5);
  return out;
}

export function readPolicy(root) {
  const p = join(root, ".kie", "evolution.json");
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

/** A person pins a value for a class (e.g. a budget); recommendations then report it. */
export function setOverride(root, cls, key, value) {
  if (!["context_budget", "skill", "coder_model"].includes(key)) throw new Error("key must be context_budget, skill or coder_model");
  const pol = readPolicy(root);
  ((pol.overrides ??= {})[cls] ??= {})[key] = value;
  mkdirSync(join(root, ".kie"), { recursive: true });
  writeFileSync(join(root, ".kie", "evolution.json"), JSON.stringify(pol, null, 2) + "\n");
  return pol;
}
