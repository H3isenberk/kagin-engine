// KIE Oracle: change-impact analysis. Given changed files (a working-tree diff, a base ref,
// or an explicit list), report what the change can affect. Every finding is labelled:
//   confirmed  - read from the index: import edges, symbol definitions, rule globs, scene deps
//   heuristic  - a prediction from names or patterns (uses-by-name edges, save-format markers)
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildGraph, buildIndex } from "../context/index.mjs";
import { extractSymbols, detectLanguage } from "../context/languages.mjs";
import { changedFiles, globToRegExp, loadConstitution } from "../rules/rules.mjs";
import { memoryForTask } from "../knowledge/knowledge.mjs";

const git = (root, args) => {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
};

const SAVE_MARKERS = /\b(store_var|get_var|var_to_bytes|bytes_to_var|ResourceSaver|ConfigFile|FileAccess\.open|JSON\.stringify|to_dict|from_dict|save_game|load_game|serialize|deserialize|_save_snapshot|state\(\)|load_state)\b|@export/;
const isTest = (p) => /(^|\/)(tests?|__tests__)\/|\.test\.|\.spec\.|(^|\/)test_[^/]*$/.test(p);

/** Symbols defined in the base version and gone (or renamed) in the working version. */
function symbolChanges(root, file, base) {
  const lang = detectLanguage(file);
  if (!lang) return null;
  const before = git(root, ["show", `${base ?? "HEAD"}:${file}`]);
  const now = existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : null;
  const names = (t) => new Set(t == null ? [] : extractSymbols(lang, t).filter((s) => s.kind !== "variable" || /^[A-Z_]+$/.test(s.name) === false).map((s) => s.name));
  const a = names(before);
  const b = names(now);
  return { removed: [...a].filter((x) => !b.has(x)), added: [...b].filter((x) => !a.has(x)), file_added: before == null, file_removed: now == null };
}

/** Lines changed per file, from the diff, mapped to the symbols whose spans contain them. */
function touchedSymbols(root, file, base, index) {
  const diff = git(root, ["diff", "-U0", base ?? "HEAD", "--", file]) ?? "";
  const lines = [];
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = +m[1];
    const n = m[2] === undefined ? 1 : +m[2];
    for (let i = 0; i < Math.max(1, n); i++) lines.push(start + i);
  }
  const syms = (index.files[file]?.sym ?? []).map(([name, kind, line]) => ({ name, kind, line }));
  const out = new Set();
  for (const l of lines) {
    let best = null;
    for (const s of syms) if (s.line <= l && (!best || s.line >= best.line)) best = s;
    if (best) out.add(`${best.kind} ${best.name}`);
  }
  return [...out];
}

/**
 * Analyse impact. opts: files (explicit list), base (git ref; default: working tree vs HEAD),
 * depth (transitive importer depth, default 2).
 */
export function impact(root, { files = null, base = null, depth = 2, index: given = null, graph = null } = {}) {
  const index = given ?? buildIndex(root).index;
  const g = graph ?? buildGraph(index);
  const changed = (files ?? changedFiles(root, base)).filter((f) => !f.startsWith(".kie/") && !f.startsWith(".godot/"));
  const findings = { changed: [], dependents: [], tests: [], rules: [], api: [], save_format: [], baselines: [], memory: [] };
  const seen = new Set(changed);
  // Transitive importers (confirmed) up to `depth`.
  let frontier = changed;
  for (let d = 1; d <= depth; d++) {
    const next = [];
    for (const f of frontier) {
      for (const r of g.rdeps.get(f) ?? []) {
        if (seen.has(r)) continue;
        seen.add(r);
        next.push(r);
        findings.dependents.push({ file: r, via: f, depth: d, evidence: "confirmed", reason: `imports ${f}` });
      }
    }
    frontier = next;
  }
  // Uses-by-name edges (heuristic: matching identifiers, no type information).
  for (const f of changed) {
    for (const [u, names] of g.usedBy?.get(f) ?? []) {
      if (seen.has(u)) continue;
      seen.add(u);
      findings.dependents.push({ file: u, via: f, depth: 1, evidence: "heuristic", reason: `uses ${names.join(", ")} defined in ${f}` });
    }
  }
  for (const f of changed) {
    const sc = symbolChanges(root, f, base);
    findings.changed.push({ file: f, touched_symbols: index.files[f] ? touchedSymbols(root, f, base, index) : [], ...(sc ? { added_symbols: sc.added, removed_symbols: sc.removed, new_file: sc.file_added, deleted: sc.file_removed } : {}) });
    if (sc && (sc.removed.length || sc.file_removed)) {
      const users = [...(g.rdeps.get(f) ?? []), ...[...(g.usedBy?.get(f)?.keys() ?? [])]];
      findings.api.push({ file: f, removed: sc.file_removed ? ["(whole file)"] : sc.removed, evidence: "confirmed", note: "symbols present in the base version are gone", possibly_broken_callers: [...new Set(users)].slice(0, 20) });
    }
    const text = existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : "";
    const m = SAVE_MARKERS.exec(text);
    if (m) findings.save_format.push({ file: f, marker: m[0], evidence: "heuristic", note: "the file reads or writes persisted data; check save/load compatibility and snapshot schemas" });
  }
  // Related tests: tests that import or use the changed or dependent files (confirmed), or share a name (heuristic).
  const impacted = new Set([...changed, ...findings.dependents.map((d) => d.file)]);
  for (const t of Object.keys(index.files).filter(isTest)) {
    const deps = g.deps.get(t) ?? new Set();
    const uses = g.uses?.get(t) ?? new Map();
    const hit = [...impacted].find((f) => deps.has(f) || uses.has(f));
    if (hit) findings.tests.push({ test: t, covers: hit, evidence: deps.has(hit) ? "confirmed" : "heuristic" });
    else {
      const stem = (p) => p.split("/").pop().replace(/\.[^.]+$/, "").replace(/^test_|\.test$|\.spec$/g, "");
      const named = changed.find((f) => stem(t) === stem(f));
      if (named) findings.tests.push({ test: t, covers: named, evidence: "heuristic", reason: "same name" });
    }
  }
  // Constitution rules whose globs cover a changed file.
  for (const r of loadConstitution(root).rules ?? []) {
    const globs = [r.check?.files, r.check?.from, r.check?.to].filter(Boolean);
    const hit = changed.filter((f) => globs.some((gl) => globToRegExp(gl).test(f)));
    if (hit.length) findings.rules.push({ rule: r.id, severity: r.severity ?? "error", description: r.description, files: hit, evidence: "confirmed" });
  }
  // Performance baselines whose scenario scene depends (transitively) on a changed file.
  const baseDir = join(root, ".kie", "sim", "baselines");
  if (existsSync(baseDir)) {
    for (const b of readdirSync(baseDir).filter((x) => x.endsWith(".json"))) {
      const name = b.replace(/\.json$/, "");
      const sp = join(root, ".kie", "scenarios", `${name}.json`);
      if (!existsSync(sp)) continue;
      const sc = JSON.parse(readFileSync(sp, "utf8"));
      const entry = (sc.scene ?? sc.script ?? "").replace("res://", "");
      const closure = new Set();
      const stack = [entry];
      while (stack.length) {
        const x = stack.pop();
        if (closure.has(x)) continue;
        closure.add(x);
        for (const d of g.deps.get(x) ?? []) stack.push(d);
      }
      const hit = changed.filter((f) => closure.has(f));
      if (hit.length) findings.baselines.push({ scenario: name, files: hit, evidence: "confirmed", action: `kie sim run ${name} (compares against the saved baseline)` });
    }
  }
  findings.memory = memoryForTask(root, changed.join(" "), changed, { limit: 5 }).map((m) => ({ id: m.id, title: m.title, layer: m.layer, status: m.status }));
  const risk = findings.api.length || findings.rules.some((r) => r.severity === "error") ? "high" : findings.dependents.length > 5 || findings.save_format.length ? "medium" : "low";
  return { base: base ?? "HEAD (working tree)", changed_files: changed.length, risk, risk_basis: "rule of thumb from counts above, not a measured probability", ...findings };
}

export function renderImpact(r) {
  const out = [`Change impact (${r.changed_files} file(s) vs ${r.base}): risk ${r.risk} (${r.risk_basis}).`];
  for (const c of r.changed) out.push(`- changed ${c.file}${c.touched_symbols.length ? `: ${c.touched_symbols.slice(0, 6).join(", ")}` : ""}${c.removed_symbols?.length ? `; REMOVED ${c.removed_symbols.join(", ")}` : ""}`);
  for (const d of r.dependents) out.push(`- dependent ${d.file} [${d.evidence}] ${d.reason}`);
  for (const t of r.tests) out.push(`- test ${t.test} [${t.evidence}] covers ${t.covers}`);
  for (const x of r.rules) out.push(`- rule ${x.rule} (${x.severity}) applies to ${x.files.join(", ")}`);
  for (const a of r.api) out.push(`- API: removed ${a.removed.join(", ")} from ${a.file}; check ${a.possibly_broken_callers.join(", ") || "no known callers"}`);
  for (const s of r.save_format) out.push(`- save format [heuristic]: ${s.file} uses ${s.marker}`);
  for (const b of r.baselines) out.push(`- baseline ${b.scenario}: run \`${b.action}\``);
  for (const m of r.memory) out.push(`- memory ${m.title} (${m.status})`);
  return out.join("\n");
}
