// KIE Immune System: deterministic project health checks. Reads the project; never edits it.
// Each finding has a severity, the evidence that produced it and a suggested action.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildGraph, buildIndex } from "../context/index.mjs";
import { checkRules } from "../rules/rules.mjs";
import { listKnowledge, recordHistory } from "../knowledge/knowledge.mjs";
import { loadAdapter, validateParams } from "../twin/twin.mjs";
import { compileModel } from "../genesis/genesis.mjs";

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    return { __error: e.message };
  }
}

/** Strongly connected components with more than one file (Tarjan), i.e. import cycles. */
export function importCycles(deps) {
  let i = 0;
  const idx = new Map();
  const low = new Map();
  const on = new Set();
  const stack = [];
  const out = [];
  const visit = (v) => {
    idx.set(v, i);
    low.set(v, i);
    i++;
    stack.push(v);
    on.add(v);
    for (const w of deps.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        on.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1) out.push(comp.sort());
    }
  };
  for (const v of deps.keys()) if (!idx.has(v)) visit(v);
  return out;
}

/** Godot scene/resource references (ext_resource path="res://...") that point at missing files. */
export function brokenReferences(root, index) {
  const projectRoots = Object.keys(index.files).filter((p) => p.endsWith("project.godot")).map((p) => p.replace(/\/?project\.godot$/, ""));
  const out = [];
  for (const f of Object.keys(index.files).filter((p) => /\.(tscn|tres|gd)$/.test(p))) {
    const proj = projectRoots.filter((r) => r === "" || f.startsWith(r + "/")).sort((a, b) => b.length - a.length)[0];
    if (proj === undefined) continue;
    let text;
    try {
      text = readFileSync(join(root, f), "utf8");
    } catch {
      continue;
    }
    const re = /(?:path="|preload\("|load\(")res:\/\/([^"]+)"/g;
    for (const m of text.matchAll(re)) {
      const rel = (proj ? proj + "/" : "") + m[1];
      if (!existsSync(join(root, rel))) out.push({ file: f, line: text.slice(0, m.index).split("\n").length, missing: `res://${m[1]}` });
    }
  }
  return out;
}

function latestJson(dir) {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  return files.length ? { file: files[0].f, data: readJson(join(dir, files[0].f)) } : null;
}

export function health(root) {
  const started = Date.now();
  const findings = [];
  const add = (severity, area, message, evidence, action) => findings.push({ severity, area, message, evidence, action });
  const { index } = buildIndex(root);
  const g = buildGraph(index);

  const rules = checkRules(root);
  for (const v of rules.violations) add(v.severity === "error" ? "error" : "warning", "constitution", `${v.rule}: ${v.message}`, `${v.file}${v.line ? `:${v.line}` : ""}`, "fix the code or change the rule in .kie/constitution.json (a person's decision)");

  for (const c of importCycles(g.deps)) add("warning", "dependencies", `import cycle between ${c.length} files`, c.join(" -> "), "break the cycle; cycles make load order fragile");

  for (const b of brokenReferences(root, index)) add("error", "assets", `missing resource ${b.missing}`, `${b.file}:${b.line}`, "restore the file or fix the reference");

  for (const k of listKnowledge(root).filter((e) => e.stale)) add("info", "memory", `memory entry "${k.title}" is stale`, `${k.id}: ${k.changed.join(", ")} changed`, `re-check and run \`kie knowledge reconfirm ${k.id}\`, or supersede it`);
  for (const k of listKnowledge(root).filter((e) => e.status === "proposed")) add("info", "memory", `agent proposal awaiting review: "${k.title}"`, k.id, "confirm or reject it in KIE Lab > Memory");

  // Configuration consistency.
  const kd = join(root, ".kie");
  const sceneExists = (res) => {
    if (!res?.startsWith("res://")) return false;
    const rel = res.slice(6);
    return existsSync(join(root, rel)) || Object.keys(index.files).some((p) => p.endsWith("/" + rel));
  };
  if (existsSync(join(kd, "scenarios"))) {
    for (const f of readdirSync(join(kd, "scenarios")).filter((x) => x.endsWith(".json"))) {
      const s = readJson(join(kd, "scenarios", f));
      if (s.__error) add("error", "config", `scenario ${f} is not valid JSON`, s.__error, "fix the file");
      else if (!sceneExists(s.scene ?? s.script)) add("error", "config", `scenario ${f} points at a missing scene or script`, String(s.scene ?? s.script), "fix the path");
    }
  }
  let adapter = null;
  if (existsSync(join(kd, "twin.json"))) {
    try {
      adapter = loadAdapter(root);
      if (!sceneExists(adapter.scene)) add("error", "config", "Digital Twin adapter scene is missing", adapter.scene, "fix .kie/twin.json");
    } catch (e) {
      add("error", "config", "Digital Twin adapter is invalid", e.message, "fix .kie/twin.json");
    }
  }
  if (existsSync(join(kd, "proof"))) {
    for (const f of readdirSync(join(kd, "proof")).filter((x) => x.endsWith(".json") && !x.endsWith("-report.json"))) {
      const s = readJson(join(kd, "proof", f));
      for (const k of Object.keys(s.params ?? {})) if (adapter && !adapter.params[k]) add("error", "config", `proof spec ${f} uses unknown parameter ${k}`, f, "align it with .kie/twin.json");
    }
  }
  if (existsSync(join(kd, "genesis"))) {
    for (const f of readdirSync(join(kd, "genesis")).filter((x) => x.endsWith(".json"))) {
      try { compileModel(readJson(join(kd, "genesis", f))); } catch (e) { add("error", "config", `Genesis model ${f} is invalid`, e.message.split("\n").slice(0, 4).join(" "), `kie genesis check ${f.slice(0, -5)}`); }
    }
  }
  if (existsSync(join(kd, "experiments")) && adapter) {
    for (const f of readdirSync(join(kd, "experiments")).filter((x) => x.endsWith(".json"))) {
      const x = readJson(join(kd, "experiments", f));
      const vars = Array.isArray(x.variables) ? x.variables : Object.entries(x.variables ?? {}).map(([name, values]) => ({ name, values }));
      for (const v of vars) {
        if (!adapter.params[v.name]) continue;
        for (const val of Array.isArray(v.values) ? v.values : [v.values]) {
          try {
            validateParams(adapter, { [v.name]: val });
          } catch (e) {
            add("warning", "config", `experiment ${f}: ${e.message}`, f, "use values inside the adapter's range");
          }
        }
      }
    }
  }

  // Latest simulation results: regressions, determinism, failed checks (including conservation).
  const last = latestJson(join(kd, "sim", "results"));
  if (last && !last.data.__error) {
    const r = last.data;
    for (const x of (r.regression ?? []).filter((y) => y.regressed)) add("error", "performance", `${x.metric} regressed ${x.change_pct}% vs baseline`, `${last.file} ${JSON.stringify(x.params)}`, "investigate before merging (kie debug --sim latest)");
    if (r.determinism && r.determinism.checked && !r.determinism.deterministic) add("error", "determinism", "simulation is not deterministic", `${last.file}: first divergence ${JSON.stringify(r.determinism.first_divergence)}`, "kie chronos diverge on two recorded timelines to find the exact tick");
    for (const g2 of r.groups ?? []) for (const a of g2.failed_asserts ?? []) add(/conserv/.test(a.name) ? "error" : "warning", /conserv/.test(a.name) ? "resource-accounting" : "simulation", `check ${a.name} failed`, `${last.file} seed ${a.seed}`, "kie debug --sim latest; kie proof to shrink it");
  }
  if (existsSync(join(kd, "proof"))) {
    for (const f of readdirSync(join(kd, "proof")).filter((x) => x.endsWith("-report.json"))) {
      const r = readJson(join(kd, "proof", f));
      for (const c of r.counterexamples ?? []) add("error", /conserv/.test(c.signature) ? "resource-accounting" : "properties", `property failure ${c.signature}`, `${f}: minimal repro ${c.scenario}`, `kie sim run ${c.scenario.split("/").pop().replace(".json", "")}`);
    }
  }

  const order = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  const summary = { errors: findings.filter((f) => f.severity === "error").length, warnings: findings.filter((f) => f.severity === "warning").length, info: findings.filter((f) => f.severity === "info").length };
  recordHistory(root, { kind: "health", ...summary });
  return { ...summary, status: summary.errors ? "unhealthy" : summary.warnings ? "attention" : "healthy", files_indexed: Object.keys(index.files).length, ms: Date.now() - started, findings };
}

export function renderHealth(h) {
  const out = [`Project health: ${h.status} (${h.errors} error(s), ${h.warnings} warning(s), ${h.info} note(s); ${h.files_indexed} files, ${h.ms} ms).`];
  for (const f of h.findings.slice(0, 60)) out.push(`- [${f.severity}] ${f.area}: ${f.message} (${f.evidence}). Action: ${f.action}`);
  if (h.findings.length > 60) out.push(`(${h.findings.length - 60} more)`);
  return out.join("\n");
}
