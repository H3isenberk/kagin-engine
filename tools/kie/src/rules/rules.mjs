// Engineering Constitution: project rules compiled into deterministic local checks.
//
// .kie/constitution.json:
// {
//   "rules": [
//     { "id": "no-print", "description": "...", "severity": "error|warn",
//       "check": { "type": "forbid_pattern", "files": "src/**/*.gd", "pattern": "\\bprint\\(", "message": "..." } },
//     { "check": { "type": "require_pattern", "files": "**/*.gd", "pattern": "^class_name|^extends", "flags": "m" } },
//     { "check": { "type": "forbid_dependency", "from": "sim/**", "to": "ui/**" } },   // uses the import graph
//     { "check": { "type": "max_lines", "files": "**/*.gd", "max": 800 } },
//     { "check": { "type": "forbid_path", "files": "addons/vendor/**" } },             // files agents must not change
//     { "check": { "type": "require_test", "files": "sim/**/*.gd", "tests": "tests/**/test_*.gd" } }
//   ]
// }
// Rules that are only prose (no check) are still returned to agents by the context compiler.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildGraph, buildIndex } from "../context/index.mjs";

export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      re += "(?:" + glob.slice(i + 1, end).split(",").map((s) => s.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|") + ")";
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re + "$");
}

export function loadConstitution(root) {
  const p = join(root, ".kie", "constitution.json");
  if (!existsSync(p)) return { rules: [] };
  return JSON.parse(readFileSync(p, "utf8"));
}

export function changedFiles(root, base) {
  const args = base ? ["diff", "--name-only", base] : ["diff", "--name-only", "HEAD"];
  const out = new Set();
  for (const a of [args, ["ls-files", "--others", "--exclude-standard"]]) {
    try {
      for (const f of execFileSync("git", ["-C", root, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")) if (f) out.add(f);
    } catch {
      /* not a git repository */
    }
  }
  return [...out];
}

/**
 * Check rules. opts.changed: only check files changed vs opts.base (default: working tree vs HEAD).
 * Returns { checked_files, rules, violations: [{ rule, severity, file, line?, message }] }.
 */
export function checkRules(root, { changed = false, base = null, extraRules = [] } = {}) {
  const constitution = loadConstitution(root);
  const rules = [...(constitution.rules ?? []), ...extraRules].filter((r) => r.check);
  const { index } = buildIndex(root);
  const all = Object.keys(index.files);
  const scope = changed ? new Set(changedFiles(root, base)) : null;
  const files = scope ? all.filter((f) => scope.has(f)) : all;
  const violations = [];
  let graph = null;
  const read = (f) => {
    try {
      return readFileSync(join(root, f), "utf8");
    } catch {
      return "";
    }
  };
  for (const r of rules) {
    const c = r.check;
    const sev = r.severity ?? "error";
    const id = r.id ?? c.type;
    const match = (f, g) => globToRegExp(g ?? "**").test(f);
    switch (c.type) {
      case "forbid_pattern":
      case "require_pattern": {
        const re = new RegExp(c.pattern, c.flags ?? "m");
        for (const f of files.filter((x) => match(x, c.files))) {
          const text = read(f);
          if (c.type === "forbid_pattern") {
            const g = new RegExp(c.pattern, (c.flags ?? "m").includes("g") ? c.flags : (c.flags ?? "m") + "g");
            let m;
            let n = 0;
            while ((m = g.exec(text)) && n++ < 20) {
              const line = text.slice(0, m.index).split("\n").length;
              violations.push({ rule: id, severity: sev, file: f, line, message: c.message ?? `Forbidden pattern ${c.pattern}` });
              if (m[0].length === 0) g.lastIndex++;
            }
          } else if (!re.test(text)) {
            violations.push({ rule: id, severity: sev, file: f, message: c.message ?? `Missing required pattern ${c.pattern}` });
          }
        }
        break;
      }
      case "max_lines":
        for (const f of files.filter((x) => match(x, c.files))) {
          const n = index.files[f].n;
          if (n > c.max) violations.push({ rule: id, severity: sev, file: f, message: c.message ?? `${n} lines, limit ${c.max}` });
        }
        break;
      case "forbid_path":
        if (scope) for (const f of [...scope].filter((x) => match(x, c.files))) violations.push({ rule: id, severity: sev, file: f, message: c.message ?? "This path must not be changed." });
        break;
      case "forbid_dependency": {
        graph ??= buildGraph(index);
        for (const f of files.filter((x) => match(x, c.from))) {
          for (const d of graph.deps.get(f) ?? []) {
            if (match(d, c.to)) violations.push({ rule: id, severity: sev, file: f, message: c.message ?? `${f} must not depend on ${d}` });
          }
        }
        break;
      }
      case "require_test": {
        const tests = all.filter((x) => match(x, c.tests));
        const testText = tests.map(read).join("\n");
        for (const f of files.filter((x) => match(x, c.files))) {
          const stem = f.split("/").pop().replace(/\.\w+$/, "");
          if (!tests.some((t) => t.includes(stem)) && !testText.includes(stem)) {
            violations.push({ rule: id, severity: sev, file: f, message: c.message ?? `No test references ${stem}` });
          }
        }
        break;
      }
      default:
        violations.push({ rule: id, severity: "warn", file: ".kie/constitution.json", message: `Unknown check type ${c.type}` });
    }
  }
  return {
    checked_files: files.length,
    rules: rules.length,
    errors: violations.filter((v) => v.severity === "error").length,
    warnings: violations.filter((v) => v.severity !== "error").length,
    violations: violations.slice(0, 200),
  };
}

/** Rules as compact text, for agents (prose rules included). */
export function describeRules(root) {
  const c = loadConstitution(root);
  return (c.rules ?? []).map((r) => `- [${r.severity ?? "error"}] ${r.id ?? r.check?.type}: ${r.description ?? r.check?.message ?? ""}${r.check ? ` (checked: ${r.check.type})` : " (prose only)"}`).join("\n");
}
