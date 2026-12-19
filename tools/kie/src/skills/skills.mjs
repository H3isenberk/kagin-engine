// Kagin Skill System: .kieskill packages, installation, activation and lazy loading.
//
// Package = gzip'd tar with kieskill.json at the root. Installed skills live in
// <KIE_HOME>/skills/<name>/<version>/; project-local skill folders in <workspace>/.kie/skills/<name>/
// are discovered too. A project chooses skills in .kie/skills.json. Agents see only names and
// one-line descriptions until they load a skill, so the library never floods a session.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { estimateTokens } from "../metrics.mjs";
import { tokenize } from "../context/index.mjs";
import { packTarGz, unpackTarGz } from "./tar.mjs";
import { insideWorkspace } from "../project.mjs";

export const SCHEMA = "kieskill/1";
const NAME_RE = /^[a-z][a-z0-9-]{1,63}$/;
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[\w.]+)?$/;
const KNOWN_TOOLS_PREFIX = /^(asset_|gltf_|blender_|godot_|kie_)/;

export const kieHome = () => process.env.KIE_HOME ?? join(homedir(), ".kie");
export const skillsHome = () => join(kieHome(), "skills");

/* semver subset: exact, ^, ~, >=, *, ranges joined by space */
export function parseVersion(v) {
  const m = VERSION_RE.exec(v);
  return m ? [+m[1], +m[2], +m[3]] : null;
}
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
export function satisfies(version, range = "*") {
  const v = parseVersion(version);
  if (!v) return false;
  return range
    .trim()
    .split(/\s+/)
    .every((r) => {
      if (r === "*" || r === "") return true;
      const op = r.match(/^(\^|~|>=|<=|>|<|=)?(.*)$/);
      const t = parseVersion(op[2]);
      if (!t) return false;
      switch (op[1]) {
        case "^":
          return cmp(v, t) >= 0 && (t[0] > 0 ? v[0] === t[0] : v[0] === 0 && v[1] === t[1]);
        case "~":
          return cmp(v, t) >= 0 && v[0] === t[0] && v[1] === t[1];
        case ">=":
          return cmp(v, t) >= 0;
        case ">":
          return cmp(v, t) > 0;
        case "<=":
          return cmp(v, t) <= 0;
        case "<":
          return cmp(v, t) < 0;
        default:
          return cmp(v, t) === 0;
      }
    });
}

/** Validate a manifest object and the files it names. Returns { errors, warnings }. */
export function validateManifest(m, fileExists = () => true) {
  const errors = [];
  const warnings = [];
  if (m.schema !== SCHEMA) errors.push(`schema must be "${SCHEMA}"`);
  if (!NAME_RE.test(m.name ?? "")) errors.push("name must be lowercase letters, digits and dashes (2-64 chars)");
  if (!parseVersion(m.version ?? "")) errors.push("version must be semver, e.g. 1.0.0");
  if (!m.description || m.description.length > 200) errors.push("description is required, at most 200 characters (agents see it before loading)");
  const instr = m.context?.instructions ?? "SKILL.md";
  const inside = (p) => typeof p === "string" && !p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes("..");
  for (const p of [instr, m.rules, ...(m.resources ?? []).map((r) => r.path)].filter((x) => x !== undefined)) {
    if (!inside(p)) errors.push(`path ${p} must stay inside the skill folder`);
  }
  if (inside(instr) && !fileExists(instr)) errors.push(`instructions file ${instr} is missing`);
  for (const r of m.resources ?? []) {
    if (!r.path || (inside(r.path) && !fileExists(r.path))) errors.push(`resource ${r.path} is missing`);
    if (!r.description) warnings.push(`resource ${r.path} has no description`);
  }
  for (const [dep, range] of Object.entries(m.dependencies ?? {})) {
    if (!NAME_RE.test(dep)) errors.push(`dependency name ${dep} is invalid`);
    if (typeof range !== "string") errors.push(`dependency ${dep} needs a version range string`);
  }
  const perms = m.permissions ?? {};
  for (const t of perms.tools ?? []) if (!KNOWN_TOOLS_PREFIX.test(t)) warnings.push(`permission for unknown tool ${t}`);
  if (perms.filesystem && !["none", "read", "write"].includes(perms.filesystem)) errors.push("permissions.filesystem must be none, read or write");
  for (const tool of m.tools ?? []) {
    if (!/^[a-z][a-z0-9_]{1,47}$/.test(tool.name ?? "")) errors.push(`tool name ${tool.name} is invalid`);
    if (!Array.isArray(tool.command) || !tool.command.length) errors.push(`tool ${tool.name} needs a command array`);
    if (!perms.exec) errors.push(`tool ${tool.name} runs a program, so permissions.exec must be true`);
  }
  if (m.rules && !fileExists(m.rules)) errors.push(`rules file ${m.rules} is missing`);
  return { errors, warnings };
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".") && e.name !== ".kieignore") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p, base));
    else if (e.isFile()) out.push(relative(base, p).split("\\").join("/"));
  }
  return out;
}

export function readSkillDir(dir) {
  const manifestPath = join(dir, "kieskill.json");
  if (!existsSync(manifestPath)) throw new Error(`${dir} has no kieskill.json`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  return { dir, manifest };
}

/** Pack a skill folder into <name>-<version>.kieskill. Adds a sha256 list of every file. */
export function packSkill(dir, outDir = process.cwd()) {
  const { manifest } = readSkillDir(dir);
  const files = walkFiles(dir).filter((f) => f !== "kieskill.json");
  const { errors } = validateManifest(manifest, (p) => files.includes(p));
  if (errors.length) throw new Error(`Invalid skill:\n- ${errors.join("\n- ")}`);
  const integrity = {};
  const entries = files.map((f) => {
    const data = readFileSync(join(dir, f));
    integrity[f] = createHash("sha256").update(data).digest("hex");
    return { path: f, data };
  });
  const finalManifest = { ...manifest, integrity };
  entries.push({ path: "kieskill.json", data: Buffer.from(JSON.stringify(finalManifest, null, 2) + "\n") });
  const out = join(outDir, `${manifest.name}-${manifest.version}.kieskill`);
  const buf = packTarGz(entries);
  writeFileSync(out, buf);
  return { file: out, sha256: createHash("sha256").update(buf).digest("hex"), files: entries.length, bytes: buf.length };
}

function registryPath() {
  return join(skillsHome(), "installed.json");
}
function readRegistry() {
  try {
    return JSON.parse(readFileSync(registryPath(), "utf8"));
  } catch {
    return { skills: {} };
  }
}
function writeRegistry(r) {
  mkdirSync(skillsHome(), { recursive: true });
  writeFileSync(registryPath(), JSON.stringify(r, null, 2));
}

/**
 * Install from a .kieskill file or a skill folder. Executable tools need trust=true
 * (the user's explicit authorization); otherwise installation stops.
 */
export function installSkill(source, { trust = false, force = false } = {}) {
  let manifest;
  let files;
  if (statSync(source).isDirectory()) {
    manifest = readSkillDir(source).manifest;
    files = walkFiles(source).map((f) => ({ path: f, data: readFileSync(join(source, f)) }));
  } else {
    files = unpackTarGz(readFileSync(source));
    const mf = files.find((f) => f.path === "kieskill.json");
    if (!mf) throw new Error("Package has no kieskill.json");
    manifest = JSON.parse(mf.data.toString("utf8"));
    // Integrity: every listed file must match, and no unlisted file may appear.
    // A package without an integrity list was not made by `kie skill pack`: refused unless forced.
    if (!manifest.integrity && !force) throw new Error("Package has no integrity list. Repack it with kie skill pack, or pass --force.");
    if (manifest.integrity) {
      for (const f of files) {
        if (f.path === "kieskill.json") continue;
        const want = manifest.integrity[f.path];
        const got = createHash("sha256").update(f.data).digest("hex");
        if (want !== got) throw new Error(`Integrity check failed for ${f.path}`);
      }
      for (const p of Object.keys(manifest.integrity)) if (!files.some((f) => f.path === p)) throw new Error(`Package is missing ${p}`);
    }
  }
  const names = files.map((f) => f.path);
  const { errors, warnings } = validateManifest(manifest, (p) => names.includes(p));
  if (errors.length) throw new Error(`Invalid skill:\n- ${errors.join("\n- ")}`);
  if ((manifest.tools?.length || manifest.permissions?.exec) && !trust) {
    throw new Error(`${manifest.name} includes executable tools (${(manifest.tools ?? []).map((t) => t.name).join(", ")}). Review them, then install again with --trust.`);
  }
  const reg = readRegistry();
  const missing = [];
  for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
    const have = reg.skills[dep];
    if (!have || !satisfies(have.version, range)) missing.push(`${dep}@${range}`);
  }
  if (missing.length && !force) throw new Error(`Missing dependencies: ${missing.join(", ")}. Install them first, or pass --force.`);
  const dest = join(skillsHome(), manifest.name, manifest.version);
  rmSync(dest, { recursive: true, force: true });
  for (const f of files) {
    const p = join(dest, f.path);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, f.data);
  }
  reg.skills[manifest.name] = { version: manifest.version, path: dest, installed: new Date().toISOString(), trusted: Boolean(trust) };
  writeRegistry(reg);
  return { name: manifest.name, version: manifest.version, path: dest, warnings };
}

export function removeSkill(name) {
  const reg = readRegistry();
  const entry = reg.skills[name];
  if (!entry) throw new Error(`${name} is not installed`);
  const dependents = Object.entries(reg.skills)
    .filter(([n, e]) => n !== name && existsSync(join(e.path, "kieskill.json")))
    .filter(([, e]) => JSON.parse(readFileSync(join(e.path, "kieskill.json"), "utf8")).dependencies?.[name]);
  if (dependents.length) throw new Error(`${name} is required by ${dependents.map(([n]) => n).join(", ")}`);
  rmSync(join(skillsHome(), name), { recursive: true, force: true });
  delete reg.skills[name];
  writeRegistry(reg);
  return { removed: name };
}

/** All skills visible to a workspace: installed (studio-wide) + project-local folders. */
export function discoverSkills(workspace) {
  const out = new Map();
  const reg = readRegistry();
  for (const [name, e] of Object.entries(reg.skills)) {
    try {
      out.set(name, { ...readSkillDir(e.path), scope: "studio", trusted: e.trusted });
    } catch {
      /* Broken install: skipped, reported by `kie skill doctor`. */
    }
  }
  const local = workspace ? join(workspace, ".kie", "skills") : null;
  if (local && existsSync(local)) {
    for (const e of readdirSync(local, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      try {
        const s = readSkillDir(join(local, e.name));
        out.set(s.manifest.name, { ...s, scope: "project", trusted: true });
      } catch {
        /* Not a skill folder. */
      }
    }
  }
  return out;
}

export function projectSkillConfig(workspace) {
  try {
    return JSON.parse(readFileSync(join(workspace, ".kie", "skills.json"), "utf8"));
  } catch {
    return { enabled: null, disabled: [] }; // null = every discovered skill is available.
  }
}

export function setSkillEnabled(workspace, name, enabled) {
  const cfg = projectSkillConfig(workspace);
  const all = [...discoverSkills(workspace).keys()];
  let list = cfg.enabled ?? all;
  list = enabled ? [...new Set([...list, name])] : list.filter((n) => n !== name);
  const next = { enabled: list.sort(), disabled: enabled ? (cfg.disabled ?? []).filter((n) => n !== name) : [...new Set([...(cfg.disabled ?? []), name])] };
  mkdirSync(join(workspace, ".kie"), { recursive: true });
  writeFileSync(join(workspace, ".kie", "skills.json"), JSON.stringify(next, null, 2));
  return next;
}

export function activeSkills(workspace) {
  const all = discoverSkills(workspace);
  const cfg = projectSkillConfig(workspace);
  const out = [];
  for (const [name, s] of all) {
    if (cfg.disabled?.includes(name)) continue;
    if (cfg.enabled && !cfg.enabled.includes(name) && s.scope !== "project") continue;
    out.push(s);
  }
  return out;
}

function instructionText(s) {
  return readFileSync(insideWorkspace(s.dir, s.manifest.context?.instructions ?? "SKILL.md"), "utf8");
}

// Light stemming so "desyncs"/"desync" and "provinces"/"province" meet. Applied to both sides.
const stem = (t) => (t.length > 4 ? t.replace(/(ings?|ers?|ed|es|s)$/, "") : t);
const stems = (text) => tokenize(text).map(stem);

/** Rank active skills for a task (and optional file paths). Cheap: manifest data only. */
export function suggestSkills(workspace, query, files = [], limit = 5) {
  const qTerms = new Set(stems(query));
  const out = [];
  for (const s of activeSkills(workspace)) {
    const m = s.manifest;
    let score = 0;
    const why = [];
    const kw = new Set([...(m.keywords ?? []), ...(m.context?.triggers?.keywords ?? [])].flatMap((k) => stems(k)));
    const hits = [...qTerms].filter((t) => kw.has(t));
    if (hits.length) {
      score += hits.length * 2;
      why.push(`keywords ${hits.slice(0, 4).join(", ")}`);
    }
    const desc = new Set(stems(`${m.title ?? ""} ${m.description}`));
    const dh = [...qTerms].filter((t) => desc.has(t));
    score += dh.length;
    for (const g of m.context?.triggers?.files ?? []) {
      const re = new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "(?:.*/)?").replace(/\*/g, "[^/]*") + "$");
      if (files.some((f) => re.test(f))) {
        score += 2;
        why.push(`files match ${g}`);
        break;
      }
    }
    if (score > 0) out.push({ name: m.name, version: m.version, description: m.description, score, why: why.join("; ") || "description match" });
  }
  return out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
}

export function listSkills(workspace) {
  const active = new Set(activeSkills(workspace).map((s) => s.manifest.name));
  return [...discoverSkills(workspace).values()].map((s) => {
    const m = s.manifest;
    let tokens = 0;
    try {
      tokens = estimateTokens(instructionText(s));
    } catch {
      tokens = -1;
    }
    return {
      name: m.name,
      version: m.version,
      scope: s.scope,
      active: active.has(m.name),
      description: m.description,
      instruction_tokens_estimated: tokens,
      resources: (m.resources ?? []).length,
      tools: (m.tools ?? []).map((t) => t.name),
      permissions: m.permissions ?? {},
    };
  });
}

/** Load a skill's instructions, or one of its resources. Logged for the Token Observatory. */
export function loadSkill(workspace, name, resource = null) {
  const s = activeSkills(workspace).find((x) => x.manifest.name === name);
  if (!s) throw new Error(`Skill ${name} is not installed or not active in this project.`);
  let text;
  if (resource) {
    const r = (s.manifest.resources ?? []).find((x) => x.path === resource);
    if (!r) throw new Error(`${name} has no resource ${resource}. Available: ${(s.manifest.resources ?? []).map((x) => x.path).join(", ")}`);
    text = readFileSync(insideWorkspace(s.dir, r.path), "utf8"); // symlinks out of the skill are refused too
  } else {
    text = instructionText(s);
    const res = (s.manifest.resources ?? []).map((r) => `- ${r.path}: ${r.description ?? ""}`).join("\n");
    if (res) text += `\n\nResources (load with kie_skill_load name=${name} resource=<path>):\n${res}`;
  }
  try {
    const dir = join(workspace, ".kie", "metrics");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "skill-loads.jsonl"), JSON.stringify({ time: new Date().toISOString(), skill: name, version: s.manifest.version, resource, tokens_estimated: estimateTokens(text) }) + "\n", { flag: "a" });
  } catch {
    /* metrics are best effort */
  }
  return text;
}

/** Run a skill's activation tests: each test has a task and expect_activate. */
export function testSkill(dir, workspace = process.cwd()) {
  const { manifest } = readSkillDir(dir);
  const files = walkFiles(dir);
  const v = validateManifest(manifest, (p) => files.includes(p));
  const results = [];
  for (const t of manifest.tests ?? []) {
    const qTerms = new Set(stems(t.task));
    const kw = new Set([...(manifest.keywords ?? []), ...(manifest.context?.triggers?.keywords ?? [])].flatMap((k) => stems(k)));
    const activated = [...qTerms].some((x) => kw.has(x));
    results.push({ task: t.task, expected: Boolean(t.expect_activate), activated, pass: activated === Boolean(t.expect_activate) });
  }
  let tokens = 0;
  try {
    tokens = estimateTokens(readFileSync(join(dir, manifest.context?.instructions ?? "SKILL.md"), "utf8"));
  } catch {
    /* reported by validation */
  }
  return { name: manifest.name, valid: v.errors.length === 0, errors: v.errors, warnings: v.warnings, instruction_tokens_estimated: tokens, tests: results, passed: results.every((r) => r.pass) };
}

/** Scaffold a new skill folder. */
export function newSkill(dir, name) {
  if (!NAME_RE.test(name)) throw new Error("Skill names use lowercase letters, digits and dashes.");
  mkdirSync(dir, { recursive: true });
  const manifest = {
    schema: SCHEMA,
    name,
    version: "0.1.0",
    title: name.replace(/-/g, " "),
    description: "One line that tells an agent when this skill helps.",
    keywords: [],
    engine: { godot: ">=4.3" },
    permissions: { tools: [], filesystem: "read", exec: false, network: false },
    context: { instructions: "SKILL.md", load: "on-demand", triggers: { keywords: [], files: [] } },
    resources: [],
    tests: [{ task: "A task this skill should help with", expect_activate: true }],
  };
  writeFileSync(join(dir, "kieskill.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(dir, "SKILL.md"), `# ${manifest.title}\n\nWhen to use this skill, then the procedure and rules an agent should follow.\n`);
  return dir;
}

export { cpSync };
