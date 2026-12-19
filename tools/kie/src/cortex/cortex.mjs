// KIE Cortex: routine engineering preparation without a model call. Deterministic rules
// and the project index decide the task's class, the skills to offer, the files to read,
// the tests to run and whether a model is needed at all. A model can still be used; Cortex
// only prepares the work and handles what does not need one.
import { compileContext, prepare } from "../context/compiler.mjs";
import { buildIndex } from "../context/index.mjs";
import { impact } from "../oracle/oracle.mjs";
import { suggestSkills } from "../skills/skills.mjs";
import { parseGodotLog } from "../debug/debugger.mjs";
import { estimateTokens } from "../metrics.mjs";
import { recommend } from "../evolution/evolution.mjs";

const CLASSES = [
  ["bugfix", /\b(fix|bug|crash|error|broken|regression|wrong|fails?|failing|null|exception|issue)\b/i],
  ["performance", /\b(slow|perf(ormance)?|optimi[sz]e|faster|fps|frame ?time|memory|allocation|profil\w*|tick_us|latency)\b/i],
  ["test", /\b(tests?|coverage|assert\w*|spec|fixture)\b/i],
  ["refactor", /\b(refactor|rename|clean ?up|extract|split|move|reorgani[sz]e|simplif\w*)\b/i],
  ["simulation", /\b(simulat\w*|scenario|seed|determinis\w*|economy|population|famine|riot|balance|tick)\b/i],
  ["asset", /\b(mesh|model|texture|material|blender|gltf|glb|asset|lod|collision|import)\b/i],
  ["docs", /\b(docs?|documentation|readme|comment|explain)\b/i],
  ["ui", /\b(ui|hud|menu|button|label|theme|layout|panel|dock)\b/i],
  ["feature", /\b(add|implement|create|new|support|introduce|build)\b/i],
];

/** Task class from keyword rules; ties go to the earlier (more specific) class. */
export function classifyTask(task) {
  const scores = CLASSES.map(([name, re]) => [name, (String(task).match(new RegExp(re.source, "gi")) ?? []).length]);
  const best = scores.filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])[0];
  return { class: best ? best[0] : "general", signals: Object.fromEntries(scores.filter(([, n]) => n)) };
}

/**
 * Requests that a local tool answers fully, so no model call is needed. Returns the tool
 * and arguments, or null.
 */
export function localRoute(task) {
  const t = String(task).trim();
  let m;
  if ((m = /^(?:run|start)\s+(?:the\s+)?(?:simulation|scenario)\s+([\w.-]+)/i.exec(t))) return { tool: "kie sim run", args: [m[1]] };
  if (/^(?:check|show|what(?:'s| is))\b.*\bhealth\b/i.test(t) || /^health( check)?$/i.test(t)) return { tool: "kie health", args: [] };
  if (/^(?:what|which).*(?:affect|impact|break)/i.test(t) || /^impact\b/i.test(t)) return { tool: "kie impact", args: [] };
  if (/^(?:check|run)\s+(?:the\s+)?(?:rules|constitution)/i.test(t)) return { tool: "kie rules", args: [] };
  if (/^(?:list|show)\s+(?:the\s+)?(?:scenarios|simulations)/i.test(t)) return { tool: "kie sim list", args: [] };
  if (/^(?:find|search|where is)\b/i.test(t)) return { tool: "kie search", args: [t.replace(/^(?:find|search|where is)\s+/i, "")] };
  return null;
}

/** Classify a log: error kinds and counts, deduplicated (Semantic Debugger parser). */
export function classifyLog(text) {
  const d = parseGodotLog(text);
  const kinds = {};
  for (const x of d) {
    const k = /Nil|null/i.test(x.message) ? "null-access" : /Parse Error|Unexpected|Expected/.test(x.type + x.message) ? "parse" : /Invalid (call|get|set|access)|nonexistent/i.test(x.message) ? "invalid-access" : /Condition .* is true|index/i.test(x.message) ? "engine-check" : x.severity;
    kinds[k] = (kinds[k] ?? 0) + x.count;
  }
  return { distinct: d.length, occurrences: d.reduce((s, x) => s + x.count, 0), kinds };
}

/**
 * Prepare a task: class, local route, context pack (paths and reasons), skills, tests to run,
 * applicable rules, and Evolution's recommended budget. Returns a compact brief.
 */
export function prepareTask(root, task, { budget = null, files = null } = {}) {
  const started = Date.now();
  const cls = classifyTask(task);
  const route = localRoute(task);
  const advice = recommend(root, { class: cls.class });
  const useBudget = budget ?? advice.context_budget?.value ?? 8000;
  const { index } = buildIndex(root);
  const prep = prepare(index);
  const pack = compileContext(root, task, { budget: useBudget, prep, reindex: false });
  const paths = pack.items.filter((i) => i.kind === "file" || i.kind === "excerpt").map((i) => i.path);
  const skills = suggestSkills(root, task, paths, 3).map((s) => s.name);
  const imp = impact(root, { files: files ?? paths.slice(0, 5), depth: 1, index, graph: prep.graph });
  const brief = {
    task,
    class: cls.class,
    signals: cls.signals,
    needs_model: !route,
    local_route: route,
    context: { budget: useBudget, used_tokens_estimated: pack.used_tokens_estimated, confidence: pack.confidence, missing: pack.missing_context, files: pack.items.map((i) => ({ path: i.path, kind: i.kind, reason: i.reason })) },
    skills,
    tests: imp.tests.map((t) => ({ test: t.test, evidence: t.evidence })),
    rules: imp.rules.map((r) => r.rule),
    advice,
    ms: Date.now() - started,
  };
  brief.brief_tokens_estimated = estimateTokens(JSON.stringify({ ...brief, context: { ...brief.context, files: brief.context.files.map((f) => f.path) } }));
  return brief;
}
