// Semantic Debugger: turns raw engine output and simulation results into a compact
// diagnostic pack an agent (or a person) can act on: deduplicated errors with their
// source location, enclosing symbol and a short excerpt, failing checks, the first
// determinism divergence, regressions, recent changes to the files involved and any
// project memory about them. Everything in the pack is observed, not inferred.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildIndex, loadIndex } from "../context/index.mjs";
import { memoryForTask } from "../knowledge/knowledge.mjs";
import { estimateTokens } from "../metrics.mjs";
import { insideWorkspace } from "../project.mjs";

const HEAD_RE = /^\s*(SCRIPT ERROR|USER SCRIPT ERROR|ERROR|USER ERROR|WARNING|USER WARNING|Parse Error):\s*(.*)$/;
const AT_RE = /^\s*at:\s*(.*?)\s*\((.+?):(\d+)\)\s*$/;
const GDS_RE = /^\s*(?:GDScript backtrace.*|\[\d+\]\s*(\S+)\s*\((res:\/\/[^:]+):(\d+)\))\s*$/;

/** Normalise a message so the same error with different values dedupes. */
export function signatureOf(type, message, file, line) {
  const norm = message.replace(/0x[0-9a-f]+/gi, "#").replace(/-?\d+(\.\d+)?/g, "#").replace(/'[^']{0,80}'/g, "'…'").replace(/"[^"]{0,80}"/g, '"…"');
  return `${type}|${norm}|${file ?? ""}:${line ?? ""}`;
}

/** Parse Godot log text into deduplicated diagnostics, in order of first appearance. */
export function parseGodotLog(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const out = new Map();
  for (let i = 0; i < lines.length; i++) {
    const h = HEAD_RE.exec(lines[i]);
    if (!h) continue;
    let type = h[1].replace("USER ", "");
    let message = h[2].trim();
    if (message.startsWith("Parse Error:")) {
      type = "Parse Error";
      message = message.slice(12).trim();
    }
    let fn = null, file = null, line = null;
    const stack = [];
    for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
      const a = AT_RE.exec(lines[j]);
      if (a && !file) {
        [fn, file, line] = [a[1], a[2], +a[3]];
        continue;
      }
      const g = GDS_RE.exec(lines[j]);
      if (g) {
        if (g[2]) stack.push({ fn: g[1], file: g[2], line: +g[3] });
        continue;
      }
      break;
    }
    if (!file && stack.length) ({ fn, file, line } = stack[0]);
    const sig = signatureOf(type, message, file, line);
    const d = out.get(sig);
    if (d) d.count++;
    else out.set(sig, { type, severity: type.includes("WARNING") ? "warning" : "error", message: message.slice(0, 400), function: fn, file, line, stack: stack.slice(0, 8), count: 1, first_line: i + 1 });
  }
  return [...out.values()];
}

function git(root, args) {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 }).trim();
  } catch {
    return "";
  }
}

/** Map res://path to a workspace-relative path, if the file is in this workspace. */
function mapResPath(root, index, file) {
  if (!file?.startsWith("res://")) return null;
  const rel = file.slice(6);
  if (index.files[rel]) return rel;
  const hit = Object.keys(index.files).find((p) => p.endsWith("/" + rel));
  return hit ?? (existsSync(join(root, rel)) ? rel : null);
}

function enclosingSymbol(index, rel, line) {
  const syms = index.files[rel]?.sym ?? [];
  let best = null;
  for (const [name, kind, l] of syms) if (l <= line && (!best || l >= best.line)) best = { name, kind, line: l };
  return best;
}

function excerpt(root, rel, line, radius = 4) {
  try {
    const src = readFileSync(join(root, rel), "utf8").split("\n");
    const from = Math.max(1, line - radius), to = Math.min(src.length, line + radius);
    const out = [];
    for (let n = from; n <= to; n++) out.push(`${n === line ? ">" : " "}${String(n).padStart(5)}| ${src[n - 1]}`);
    return out.join("\n");
  } catch {
    return null;
  }
}

/** Newest simulation result in .kie/sim/results, or a named one inside the workspace. */
export function loadSimResult(root, which = "latest") {
  if (which && which !== "latest") return JSON.parse(readFileSync(insideWorkspace(root, which), "utf8"));
  const dir = join(root, ".kie", "sim", "results");
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  return files.length ? JSON.parse(readFileSync(join(dir, files[0].f), "utf8")) : null;
}

function simFindings(sim) {
  if (!sim) return null;
  const runs = sim.raw_runs ?? [];
  const f = {
    scenario: sim.scenario ?? sim.name ?? null,
    ok: sim.ok ?? null,
    failed_runs: runs.filter((r) => r.exit_code !== 0 || r.timed_out || !r.done).map((r) => ({ seed: r.seed, params: r.params, exit_code: r.exit_code, timed_out: r.timed_out, done: r.done })).slice(0, 10),
    failed_asserts: [],
    determinism: sim.determinism && !sim.determinism.deterministic ? sim.determinism : null,
    regressions: (sim.regression ?? []).filter((r) => r.regressed),
  };
  const seen = new Set();
  for (const r of runs)
    for (const a of r.asserts ?? [])
      if (!a.ok) {
        const k = `${a.name}|${a.message ?? ""}`;
        if (seen.has(k)) continue;
        seen.add(k);
        f.failed_asserts.push({ seed: r.seed, ...a });
      }
  for (const a of sim.assertions ?? []) if (!a.ok) f.failed_asserts.push(a);
  f.failed_asserts = f.failed_asserts.slice(0, 15);
  return f;
}

/**
 * Build a diagnostic pack.
 * opts: log (text), sim (result object), budget (tokens, default 3000), memory (default true)
 */
export function diagnosticPack(root, { log = "", sim = null, budget = 3000, memory = true } = {}) {
  const index = loadIndex(root) ?? buildIndex(root).index;
  let simLog = "";
  if (sim) for (const r of sim.raw_runs ?? []) simLog += (r.errors ?? []).join("\n") + "\n";
  const diags = parseGodotLog(`${log}\n${simLog}`);
  const files = new Set();
  for (const d of diags) {
    d.path = mapResPath(root, index, d.file);
    if (d.path) {
      files.add(d.path);
      d.symbol = enclosingSymbol(index, d.path, d.line);
    }
  }
  diags.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) || b.count - a.count);
  const findings = simFindings(sim);
  const changes = [...files].slice(0, 6).map((f) => ({
    file: f,
    uncommitted: git(root, ["status", "--porcelain", "--", f]) !== "",
    recent_commits: git(root, ["log", "-n", "3", "--date=short", "--format=%h %ad %s", "--", f]).split("\n").filter(Boolean),
  }));
  const mem = memory && (diags.length || findings) ? memoryForTask(root, diags.map((d) => d.message).join(" ") + " " + (findings?.failed_asserts ?? []).map((a) => a.name).join(" "), [...files], { limit: 4 }) : [];
  const pack = { diagnostics: diags, simulation: findings, changes, memory: mem, files: [...files], stats: { errors: diags.filter((d) => d.severity === "error").length, warnings: diags.filter((d) => d.severity === "warning").length, occurrences: diags.reduce((s, d) => s + d.count, 0) } };
  pack.text = renderDiagnosticPack(root, pack, budget);
  pack.tokens_estimated = estimateTokens(pack.text);
  return pack;
}

export function renderDiagnosticPack(root, pack, budget = 3000) {
  const parts = [];
  const add = (s) => {
    if (estimateTokens(parts.join("\n") + s) > budget) return false;
    parts.push(s);
    return true;
  };
  const { stats } = pack;
  add(`# Diagnostic pack\n${stats.errors} distinct error(s), ${stats.warnings} warning(s), ${stats.occurrences} occurrence(s) in total.`);
  const s = pack.simulation;
  if (s) {
    const lines = [`\n## Simulation${s.scenario ? ` ${s.scenario}` : ""}: ${s.ok === false ? "FAILED" : s.ok ? "passed" : "unknown"}`];
    for (const r of s.failed_runs) lines.push(`- run seed ${r.seed} ${JSON.stringify(r.params ?? {})}: ${r.timed_out ? "timed out" : !r.done ? "did not finish" : `exit ${r.exit_code}`}`);
    for (const a of s.failed_asserts) lines.push(`- check failed: ${a.name}${a.seed !== undefined ? ` (seed ${a.seed})` : ""}${a.message ? `: ${a.message}` : ""}`);
    if (s.determinism) lines.push(`- NOT deterministic: first divergence ${JSON.stringify(s.determinism.first_divergence)}`);
    for (const r of s.regressions) lines.push(`- regression: ${r.metric} ${r.baseline} → ${r.current} (${r.change_pct}%) for ${JSON.stringify(r.params)}`);
    add(lines.join("\n"));
  }
  let shown = 0;
  for (const d of pack.diagnostics) {
    const where = d.path ? `${d.path}:${d.line}${d.symbol ? ` in ${d.symbol.kind} ${d.symbol.name}` : ""}` : d.file ? `${d.file}:${d.line} (outside the project)` : "no location";
    let block = `\n## ${d.type}${d.count > 1 ? ` ×${d.count}` : ""}: ${d.message}\nat ${where}${d.function ? `, function ${d.function}` : ""}`;
    if (d.stack.length > 1) block += `\nstack: ${d.stack.map((f) => `${f.fn} ${f.file.replace("res://", "")}:${f.line}`).join(" ← ")}`;
    const ex = d.path && shown < 5 ? excerpt(root, d.path, d.line) : null;
    if (ex) block += "\n```\n" + ex + "\n```";
    if (!add(block)) {
      add(`\n(${pack.diagnostics.length - shown} more diagnostic(s) omitted to fit the budget)`);
      break;
    }
    shown++;
  }
  if (pack.changes.length) {
    const lines = ["\n## Recent changes to these files"];
    for (const c of pack.changes) lines.push(`- ${c.file}${c.uncommitted ? " (uncommitted edits)" : ""}: ${c.recent_commits.join("; ") || "no commits"}`);
    add(lines.join("\n"));
  }
  if (pack.memory.length) {
    const lines = ["\n## Project memory (verify against the code)"];
    for (const m of pack.memory) lines.push(`- [${m.layer}] ${m.title} (${m.status}): ${String(m.body).slice(0, 300)}`);
    add(lines.join("\n"));
  }
  if (!pack.diagnostics.length && !s) add("\nNo errors, warnings or simulation results were found.");
  return parts.join("\n");
}
