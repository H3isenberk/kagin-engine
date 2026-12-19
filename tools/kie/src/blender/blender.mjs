// KIE Blender bridge. Blender (GPL) always runs as its own process: KIE starts the user's installed
// Blender with a KIE-owned Python script (kie_blender.py) and exchanges JSON files with it. No
// Blender code is linked into, bundled with or loaded by KIE.
//
// Files
//   ~/.kie/blender.json                 which Blender executable to use (set by the person: kie blender use)
//   ~/.kie/grants/blender-scripts.json  time-limited permission for arbitrary Blender scripts (person only)
//   <ws>/.kie/blender.json              links: .blend source -> glTF target in the project (tracked)
//   <ws>/.kie/blender/                  runtime: requests, live status, audit.jsonl (ignored cache)
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { recordHistory } from "../knowledge/knowledge.mjs";
import { findProject, insideWorkspace, readJson } from "../project.mjs";
import { kieHome } from "../skills/skills.mjs";

export const BRIDGE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "kie_blender.py");
export const RECOMMENDED = "4.5";
const MAC_EXE = "Contents/MacOS/Blender";

/** macOS: Blender.app, versioned copies such as "Blender 4.5.app", in /Applications or ~/Applications,
 * then Spotlight (bundle id org.blenderfoundation.blender). The newest 4.5 LTS is preferred. */
function macCandidates() {
  if (process.platform !== "darwin" && !process.env.KIE_TEST_MAC_APPS) return [];
  const roots = (process.env.KIE_TEST_MAC_APPS ?? `/Applications${delimiter}${join(process.env.HOME ?? "", "Applications")}`).split(delimiter);
  const apps = [];
  for (const r of roots) {
    try {
      for (const e of readdirSync(r)) if (/^Blender.*\.app$/i.test(e)) apps.push(join(r, e, MAC_EXE));
    } catch {
      /* folder missing */
    }
  }
  if (process.platform === "darwin") {
    try {
      const found = execFileSync("mdfind", ["kMDItemCFBundleIdentifier == 'org.blenderfoundation.blender'"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
      for (const l of found.split("\n")) if (l.trim().endsWith(".app")) apps.push(join(l.trim(), MAC_EXE));
    } catch {
      /* Spotlight off */
    }
  }
  // "Blender 4.5.app" sorts before "Blender 5.0.app"; prefer names that mention 4.5, then plain Blender.app.
  const score = (p) => (/4\.5/.test(p) ? 0 : /Blender\.app/.test(p) ? 1 : 2);
  return [...new Set(apps)].sort((a, b) => score(a) - score(b) || a.localeCompare(b));
}

// ---------------------------------------------------------------------------------------------
// Locating Blender

function onPath(name) {
  for (const d of (process.env.PATH ?? "").split(delimiter)) {
    const p = join(d, name);
    try {
      if (statSync(p).isFile()) return p;
    } catch {
      /* next */
    }
  }
  return null;
}

const versionCache = new Map();

/** `blender --version`, cached per executable path, size and modification time (it takes ~1 s). */
export function blenderVersion(exe) {
  let st;
  try {
    st = statSync(exe);
  } catch {
    return null;
  }
  const key = `${exe}|${st.size}|${st.mtimeMs}`;
  if (versionCache.has(key)) return versionCache.get(key);
  const diskPath = join(kieHome(), "cache", "blender-version.json");
  const disk = readJson(diskPath, {});
  if (disk[key]) return versionCache.set(key, disk[key]).get(key);
  let v = null;
  try {
    const outText = execFileSync(exe, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
    const m = outText.match(/Blender\s+(\d+)\.(\d+)(?:\.(\d+))?([^\n]*)/);
    if (m) v = { version: `${m[1]}.${m[2]}${m[3] ? "." + m[3] : ""}`, major: +m[1], minor: +m[2], lts: /LTS/.test(m[4]), line: m[0].trim() };
  } catch {
    v = null;
  }
  if (v) {
    try {
      mkdirSync(dirname(diskPath), { recursive: true });
      writeFileSync(diskPath, JSON.stringify({ ...disk, [key]: v }));
    } catch {
      /* cache is optional */
    }
  }
  versionCache.set(key, v);
  return v;
}

const CPU = { 0x01000007: "x86_64", 0x0100000c: "arm64", 7: "i386", 12: "arm" };

/** CPU architectures in a Mach-O executable (thin or universal), read from its header. Null when
 * the file is not Mach-O (a Linux binary, a shell wrapper). No external tool is needed. */
export function machoArchs(exe) {
  let fd;
  try {
    fd = openSync(exe, "r");
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, 4096, 0);
    if (n < 8) return null;
    const be = buf.readUInt32BE(0);
    if (be === 0xcafebabe || be === 0xcafebabf) {
      const count = Math.min(buf.readUInt32BE(4), 16);
      const step = be === 0xcafebabf ? 32 : 20;
      const out = [];
      for (let i = 0; i < count && 8 + i * step + 4 <= n; i++) out.push(CPU[buf.readUInt32BE(8 + i * step)] ?? "other");
      return out;
    }
    const le = buf.readUInt32LE(0);
    if (le === 0xfeedfacf || le === 0xfeedface) return [CPU[buf.readUInt32LE(4)] ?? "other"];
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function candidateList() {
  const cfg = readJson(join(kieHome(), "blender.json"), {});
  return [
    [process.env.KIE_BLENDER, "KIE_BLENDER"],
    [cfg.executable, "~/.kie/blender.json"],
    ...macCandidates().map((p) => [p, "macOS application"]),
    [onPath("blender"), "PATH"],
  ].filter(([p]) => p);
}

/** Why a candidate cannot be used, before spending a second on starting it. */
function rejection(p, hostArch = process.env.KIE_TEST_HOST_ARCH ?? process.arch) {
  if (!existsSync(p)) return "file does not exist";
  let st;
  try {
    st = statSync(p);
  } catch (e) {
    return `cannot be read (${e.code})`;
  }
  if (!st.isFile()) return "not a file (give the executable: on macOS Blender.app/Contents/MacOS/Blender)";
  if (process.platform !== "win32" && !(st.mode & 0o111)) return "not executable";
  const archs = machoArchs(p);
  if (archs && hostArch === "x64" && !archs.includes("x86_64")) return `built for ${archs.join("+")} only: this is the Apple Silicon download and cannot run on an Intel Mac. Download the "macOS Intel" build of Blender ${RECOMMENDED} LTS.`;
  return null;
}

/** Find the Blender executable: KIE_BLENDER, ~/.kie/blender.json, the macOS app, then PATH. */
export function findBlender() {
  for (const [p, source] of candidateList()) {
    if (rejection(p)) continue;
    const v = blenderVersion(p);
    if (v) return { executable: p, source, ...v, recommended: `${v.major}.${v.minor}` === RECOMMENDED };
  }
  return null;
}

/** First-launch diagnostics: every place KIE looked and why each candidate was or was not used.
 * Only paths and versions: no environment values are included. */
export function discoverBlender() {
  let chosen = false;
  const candidates = candidateList().map(([p, source]) => {
    const why = rejection(p);
    if (why) return { path: p, source, usable: false, reason: why };
    const archs = machoArchs(p);
    const v = blenderVersion(p);
    if (!v) {
      let reason = "did not answer --version like Blender";
      if (process.platform === "darwin") {
        try {
          execFileSync("xattr", ["-p", "com.apple.quarantine", p.replace(/\/Contents\/MacOS\/Blender$/, "")], { stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
          reason += ". The app is still quarantined by macOS: open Blender once from Finder (right-click > Open) so Gatekeeper lets it run.";
        } catch {
          /* no quarantine flag */
        }
      }
      return { path: p, source, usable: false, reason, ...(archs ? { architectures: archs } : {}) };
    }
    const used = !chosen;
    chosen = true;
    return { path: p, source, usable: true, used, version: v.version, lts: v.lts, ...(archs ? { architectures: archs } : {}) };
  });
  return { platform: process.platform, arch: process.env.KIE_TEST_HOST_ARCH ?? process.arch, searched: process.platform === "darwin" || process.env.KIE_TEST_MAC_APPS ? ["KIE_BLENDER", "~/.kie/blender.json", "/Applications/Blender*.app", "~/Applications/Blender*.app", "Spotlight", "PATH"] : ["KIE_BLENDER", "~/.kie/blender.json", "PATH"], candidates };
}

export function useBlender(exe) {
  const p = resolve(exe);
  const v = blenderVersion(p);
  if (!v) throw new Error(`${p} did not answer --version like Blender.`);
  mkdirSync(kieHome(), { recursive: true });
  writeFileSync(join(kieHome(), "blender.json"), JSON.stringify({ executable: p }, null, 2) + "\n");
  return { executable: p, ...v };
}

function requireBlender() {
  const b = findBlender();
  if (!b) throw new Error(`Blender not found. Install Blender ${RECOMMENDED} LTS from blender.org, or run: kie blender use /path/to/blender (or set KIE_BLENDER).`);
  return b;
}

// ---------------------------------------------------------------------------------------------
// Paths

const runtimeDir = (ws) => join(ws, ".kie", "blender");
const linksFile = (ws) => join(ws, ".kie", "blender.json");

/** Resolve a user path: res:// maps into the Godot project, relative paths into the workspace. */
export function resolvePath(ws, p) {
  if (!p) throw new Error("path is required");
  if (p.startsWith("res://")) {
    const proj = findProject(ws) ?? ws;
    return resolve(proj, p.slice("res://".length));
  }
  return resolve(ws, p);
}

const inside = (root, p) => {
  const r = relative(resolve(root), resolve(p));
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

/** Export targets must stay inside the workspace and be .glb/.gltf (agents cannot write elsewhere). */
export function checkTarget(ws, target, format) {
  const abs = resolvePath(ws, target);
  if (!inside(ws, abs)) throw new Error(`Export target ${abs} is outside the workspace ${ws}.`);
  // Follow symlinks too: a linked folder inside the project must not lead outside it.
  try {
    insideWorkspace(ws, abs);
  } catch {
    throw new Error(`Export target ${abs} is outside the workspace ${ws} once symlinks are followed.`);
  }
  const ext = abs.toLowerCase().split(".").pop();
  const fmt = format ?? (ext === "gltf" ? "GLTF_SEPARATE" : "GLB");
  if (fmt === "GLB" && ext !== "glb") throw new Error("A GLB export target must end in .glb");
  if (fmt === "GLTF_SEPARATE" && ext !== "gltf") throw new Error("A GLTF_SEPARATE export target must end in .gltf");
  return { abs, format: fmt };
}

export function checkSource(ws, blend) {
  const abs = resolvePath(ws, blend);
  if (!abs.toLowerCase().endsWith(".blend")) throw new Error(`${abs} is not a .blend file.`);
  if (!existsSync(abs)) throw new Error(`${abs} does not exist.`);
  return abs;
}

const toRes = (ws, abs) => {
  const proj = findProject(ws);
  return proj && inside(proj, abs) ? "res://" + relative(proj, abs).split(sep).join("/") : null;
};
const store = (ws, abs) => (inside(ws, abs) ? relative(ws, abs).split(sep).join("/") : abs);

// ---------------------------------------------------------------------------------------------
// Running Blender

/**
 * Run one op in a fresh background Blender: factory settings (no user add-ons), scripts embedded
 * in the .blend disabled, a timeout, and a JSON request/response exchanged through temp files.
 */
export async function runOp(op, args = {}, { blend = null, timeoutMs = 180000, blender = null } = {}) {
  const b = blender ?? requireBlender();
  const dir = mkdtempSync(join(tmpdir(), "kie-blender-"));
  const req = join(dir, "request.json");
  const res = join(dir, "response.json");
  // deadline_s: Blender ends itself shortly after KIE would have given up, so a KIE process that
  // was killed (no timer left to stop the child) does not leave a Blender running for ever.
  writeFileSync(req, JSON.stringify({ op, args, deadline_s: Math.ceil(timeoutMs / 1000) + 10 }));
  const argv = ["--background", "--factory-startup", "--disable-autoexec", ...(blend ? [blend] : []), "--python-exit-code", "3", "--python", BRIDGE_SCRIPT, "--", req, res];
  const env = { ...process.env };
  for (const k of ["PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "BLENDER_USER_SCRIPTS", "BLENDER_SYSTEM_SCRIPTS"]) delete env[k];
  const started = Date.now();
  try {
    const { code, stderr, timedOut } = await new Promise((done) => {
      const child = spawn(b.executable, argv, { stdio: ["ignore", "ignore", "pipe"], env });
      let err = "";
      child.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        done({ code: null, stderr: err, timedOut: true });
      }, timeoutMs);
      child.on("error", (e) => {
        clearTimeout(timer);
        done({ code: null, stderr: String(e.message), timedOut: false });
      });
      child.on("exit", (c) => {
        clearTimeout(timer);
        done({ code: c, stderr: err, timedOut: false });
      });
    });
    if (timedOut) throw new Error(`Blender ${op} timed out after ${timeoutMs} ms and was stopped.`);
    const out = readJson(res);
    if (!out) throw new Error(`Blender exited with code ${code} and no result. ${stderr.trim().split("\n").slice(-5).join(" | ")}`);
    if (!out.ok) {
      // Where in KIE's Blender-side code it failed (file name and line only: no user paths).
      const frames = [...String(out.trace ?? "").matchAll(/File "[^"]*?([^"/\\]+\.py)", line (\d+), in (\w+)/g)];
      const at = frames.length ? ` (${frames.slice(-2).map((f) => `${f[1]}:${f[2]} ${f[3]}`).join(" < ")})` : "";
      throw new Error(`Blender ${op} failed: ${out.error}${at}`);
    }
    return { ...out.result, _ms: Date.now() - started };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Read-only tools

/** .blend files inside the Godot project that Godot will try to import itself (no .gdignore above). */
function projectBlends(proj, limit = 50) {
  const found = [];
  const walk = (dir, rel) => {
    if (found.length >= limit || existsSync(join(dir, ".gdignore"))) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      if (e.isDirectory()) walk(join(dir, e.name), rel + e.name + "/");
      else if (e.name.toLowerCase().endsWith(".blend")) found.push("res://" + rel + e.name);
    }
  };
  try {
    walk(proj, "");
  } catch {
    /* unreadable folder */
  }
  return found;
}

export async function status(ws, { selftest = false } = {}) {
  const b = findBlender();
  let check;
  if (selftest && b) {
    try {
      const { _ms, ...r } = await runOp("selftest", {}, { timeoutMs: 120000 });
      check = { ...r, ms: _ms };
    } catch (e) {
      check = { ok: false, problems: [e.message] };
    }
  }
  const proj = findProject(ws);
  const blends = proj ? projectBlends(proj) : [];
  return {
    blender: b,
    found: Boolean(b),
    ...(check ? { selftest: check } : {}),
    ...(!b || selftest ? { discovery: discoverBlender() } : {}),
    recommended_version: `${RECOMMENDED} LTS`,
    install_hint: process.platform === "darwin" ? "Download Blender 4.5 LTS for Intel (x64) macOS from blender.org (not the Apple Silicon build on an Intel Mac) and drag it to /Applications." : "Install Blender 4.5 LTS from blender.org.",
    note: b ? (b.recommended ? "Recommended LTS line." : `Blender ${b.version} works but KIE is tested against ${RECOMMENDED} LTS.`) : `Install Blender ${RECOMMENDED} LTS, then kie blender use <path> if it is not in /Applications or on PATH.`,
    godot_native_import: proj
      ? {
          hint: "Godot imports .blend files inside the project itself when Editor Settings > FileSystem > Import > Blender > Blender Path points to this executable. Use that for .blend files that live in the project; use links (glTF export) for source art kept outside it or in a folder with a .gdignore file.",
          blender_path_setting: b?.executable ?? null,
          blend_files_godot_imports: blends,
          warning: blends.length ? "Without the Blender Path setting, these .blend files fail to import (the headless import logs an error). Set the path, or move them to a folder with a .gdignore and link them." : undefined,
        }
      : null,
    links: listLinks(ws).length,
    scripts_allowed: scriptsAllowed(ws).allowed,
  };
}

export async function info(ws, blend, { limit = 200, summary = false } = {}) {
  const r = await runOp("info", { limit }, { blend: checkSource(ws, blend) });
  if (!summary) return r;
  // Token-efficient view: totals and the heaviest meshes only.
  const objs = r.objects ?? [];
  const meshes = objs.filter((o) => o.mesh).sort((a, b) => (b.tris_evaluated ?? b.tris ?? 0) - (a.tris_evaluated ?? a.tris ?? 0));
  const types = {};
  for (const o of objs) types[o.type] = (types[o.type] ?? 0) + 1;
  return {
    file: r.file,
    blender_version: r.blender_version,
    units: r.units,
    totals: r.totals,
    object_types: types,
    heaviest_meshes: meshes.slice(0, 8).map((o) => ({ name: o.name, tris: o.tris_evaluated ?? o.tris, materials: o.materials })),
    materials: (r.materials ?? []).map((m) => m.name),
    missing_images: (r.images ?? []).filter((i) => i.missing).map((i) => i.name),
    actions: (r.actions ?? []).length,
    note: "summary view; call without summary for every object",
  };
}

export async function lint(ws, blend, { max_tris_object, max_tris_total } = {}) {
  return runOp("lint", { max_tris_object, max_tris_total }, { blend: checkSource(ws, blend) });
}

export async function exportGltf(ws, blend, target, { format, objects, apply_modifiers = true, animations = true } = {}) {
  const src = checkSource(ws, blend);
  const t = checkTarget(ws, target, format);
  mkdirSync(join(runtimeDir(ws), "tmp"), { recursive: true });
  const r = await runOp("export_gltf", { path: t.abs, format: t.format, objects, apply_modifiers, animations, tmp_root: join(runtimeDir(ws), "tmp") }, { blend: src });
  recordHistory(ws, { kind: "blender", event: "export", source: store(ws, src), target: store(ws, t.abs), bytes: r.bytes });
  return { ...r, res_path: toRes(ws, t.abs), reimport: "Godot reimports the file on its next filesystem scan (when the KIE editor window gets focus)." };
}

// ---------------------------------------------------------------------------------------------
// Links: a .blend kept anywhere, exported to a glTF inside the project

export function listLinks(ws) {
  const cfg = readJson(linksFile(ws), {});
  return (cfg.links ?? []).map((l) => {
    const src = resolvePath(ws, l.source);
    const tgt = resolvePath(ws, l.target);
    const sm = existsSync(src) ? statSync(src).mtimeMs : null;
    const tm = existsSync(tgt) ? statSync(tgt).mtimeMs : null;
    const portable = !isAbsolute(l.source) && !/^[A-Za-z]:[\\/]/.test(l.source);
    return { ...l, source_abs: src, target_abs: tgt, res_path: toRes(ws, tgt), source_exists: sm !== null, stale: sm !== null && (tm === null || sm > tm), ...(portable ? {} : { portable: false, note: "absolute source path: this link only works on this machine. Keep the .blend inside the workspace (a folder with .gdignore) for a shared project." }) };
  });
}

export function addLink(ws, blend, target, { format, objects, apply_modifiers = true, animations = true } = {}) {
  const src = checkSource(ws, blend);
  const t = checkTarget(ws, target, format);
  const cfg = readJson(linksFile(ws), {});
  const links = (cfg.links ?? []).filter((l) => resolvePath(ws, l.target) !== t.abs);
  // The id comes from the workspace-relative target, so it is the same on every machine.
  const link = { id: createHash("sha1").update(store(ws, t.abs)).digest("hex").slice(0, 8), source: store(ws, src), target: store(ws, t.abs), format: t.format, apply_modifiers, animations, ...(objects?.length ? { objects } : {}) };
  links.push(link);
  mkdirSync(join(ws, ".kie"), { recursive: true });
  writeFileSync(linksFile(ws), JSON.stringify({ ...cfg, links }, null, 2) + "\n");
  return link;
}

export function removeLink(ws, id) {
  const cfg = readJson(linksFile(ws), {});
  const before = (cfg.links ?? []).length;
  const links = (cfg.links ?? []).filter((l) => l.id !== id);
  writeFileSync(linksFile(ws), JSON.stringify({ ...cfg, links }, null, 2) + "\n");
  return { removed: before - links.length };
}

/** Re-export every link whose .blend is newer than its glTF (or all with force). */
export async function sync(ws, { force = false, id = null } = {}) {
  const results = [];
  for (const l of listLinks(ws)) {
    if (id && l.id !== id) continue;
    if (!l.source_exists) {
      results.push({ id: l.id, ok: false, error: `source missing: ${l.source}` });
      continue;
    }
    if (!l.stale && !force) {
      results.push({ id: l.id, ok: true, skipped: "up to date" });
      continue;
    }
    try {
      const r = await exportGltf(ws, l.source_abs, l.target_abs, { format: l.format, objects: l.objects, apply_modifiers: l.apply_modifiers, animations: l.animations });
      results.push({ id: l.id, ok: true, exported: r.res_path ?? r.path, bytes: r.bytes, ms: r._ms });
    } catch (e) {
      results.push({ id: l.id, ok: false, error: e.message });
    }
  }
  return { results, exported: results.filter((r) => r.exported).length, failed: results.filter((r) => !r.ok).length };
}

/**
 * Open a .blend in Blender with its UI, as a separate, detached process. KIE asks that Blender to
 * re-export the file's links on every save (save_post handler), so the person edits in Blender,
 * presses Ctrl+S, and Godot picks up the new glTF on its next filesystem scan.
 */
export function openInBlender(ws, blend, { link_to = null, format, trust_scripts = false } = {}) {
  const b = requireBlender();
  const src = checkSource(ws, blend);
  if (link_to) addLink(ws, src, link_to, { format });
  const links = listLinks(ws).filter((l) => l.source_abs === src).map((l) => ({ target: l.target_abs, format: l.format, objects: l.objects, apply_modifiers: l.apply_modifiers, animations: l.animations }));
  const rt = runtimeDir(ws);
  mkdirSync(rt, { recursive: true });
  const tag = randomBytes(4).toString("hex");
  const req = join(rt, `live-${tag}.json`);
  const statusPath = join(rt, "live-status.json");
  mkdirSync(join(rt, "tmp"), { recursive: true });
  writeFileSync(req, JSON.stringify({ op: "live", args: { links, status_path: statusPath, source: src, tmp_root: join(rt, "tmp") } }));
  // Scripts embedded in the .blend (drivers, text blocks set to register) stay off unless the person
  // asks for them on the command line: a downloaded .blend must not run code because an agent opened it.
  const argv = [trust_scripts ? "--enable-autoexec" : "--disable-autoexec", src, ...(links.length ? ["--python", BRIDGE_SCRIPT, "--", req, join(rt, `live-${tag}.out.json`)] : [])];
  const child = spawn(b.executable, argv, { detached: true, stdio: "ignore" });
  child.unref();
  recordHistory(ws, { kind: "blender", event: "open", source: store(ws, src), links: links.length });
  return {
    pid: child.pid,
    blend: src,
    embedded_scripts: trust_scripts ? "enabled by the person" : "disabled (python drivers in the file do not run; open with: kie blender open <file> --trust-scripts)",
    auto_export: links.map((l) => toRes(ws, l.target) ?? l.target),
    status_file: statusPath,
    note: links.length
      ? "Every save in Blender re-exports these targets. Godot reimports them when the KIE editor window gets focus."
      : "No link for this file, so nothing is exported on save. Pass link_to (a res:// .glb path) to export on save, or keep the .blend inside the project and let Godot import it directly.",
  };
}

// ---------------------------------------------------------------------------------------------
// Arbitrary scripts: denied unless the PERSON granted it (env var on the MCP server they started, or
// a time-limited grant made with the CLI). A project file cannot enable it, because agents can write
// project files; .kie/policy.json can only turn it off.

const grantFile = () => join(kieHome(), "grants", "blender-scripts.json");

export function scriptsAllowed(ws) {
  const policy = readJson(join(ws, ".kie", "policy.json"), {});
  if (String(policy?.tools?.blender_run_script ?? "").toLowerCase() === "deny") return { allowed: false, reason: ".kie/policy.json denies blender_run_script" };
  if (process.env.KIE_BLENDER_SCRIPTS === "allow") return { allowed: true, reason: "KIE_BLENDER_SCRIPTS=allow" };
  const g = readJson(grantFile(), {})[resolve(ws)];
  if (g && Date.parse(g.expires) > Date.now()) return { allowed: true, reason: `granted until ${g.expires}`, expires: g.expires };
  return { allowed: false, reason: "No grant. The person can allow Blender scripts for this workspace with: kie blender allow-scripts --minutes 30" };
}

export function allowScripts(ws, minutes = 30) {
  const m = Math.max(0, Math.min(Number(minutes) || 0, 24 * 60));
  const f = grantFile();
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  const all = readJson(f, {});
  if (m === 0) delete all[resolve(ws)];
  else all[resolve(ws)] = { expires: new Date(Date.now() + m * 60000).toISOString() };
  writeFileSync(f, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  chmodSync(f, 0o600);
  return m === 0 ? { revoked: true } : { allowed_until: all[resolve(ws)].expires };
}

function audit(ws, entry) {
  try {
    mkdirSync(runtimeDir(ws), { recursive: true });
    appendFileSync(join(runtimeDir(ws), "audit.jsonl"), JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    /* best effort */
  }
}

export async function runScript(ws, { code, blend = null, save = false, script_args = {}, name = "agent-script" }) {
  if (typeof code !== "string" || !code.trim()) throw new Error("code is required");
  const sha256 = createHash("sha256").update(code).digest("hex");
  const gate = scriptsAllowed(ws);
  if (!gate.allowed) {
    audit(ws, { tool: "blender_run_script", decision: "denied", reason: gate.reason, sha256, blend, chars: code.length });
    throw new Error(`blender_run_script is an execute tool and is not allowed: ${gate.reason}`);
  }
  const src = blend ? checkSource(ws, blend) : null;
  if (save && !src) throw new Error("save needs a blend file");
  // Keep a copy of exactly what ran, next to the audit log.
  mkdirSync(join(runtimeDir(ws), "scripts"), { recursive: true });
  writeFileSync(join(runtimeDir(ws), "scripts", `${sha256.slice(0, 16)}.py`), code);
  audit(ws, { tool: "blender_run_script", decision: "allowed", reason: gate.reason, sha256, blend: src, save, chars: code.length });
  const r = await runOp("run_script", { code, save, script_args, name: basename(name) }, { blend: src });
  recordHistory(ws, { kind: "blender", event: "script", sha256: sha256.slice(0, 16), blend: src && store(ws, src), saved: Boolean(r.saved) });
  return r;
}

// ---------------------------------------------------------------------------------------------
// Procedural asset factory (3.7)

export const GENERATORS = ["modular_building", "industrial_facility", "road", "fence", "street_furniture", "shipping_container", "simple_vehicle", "environment_prop"];

export async function procgen(ws, { generator, seed = 0, params = {}, target = null, save_blend = null, name = null, overwrite = false }) {
  if (!GENERATORS.includes(generator)) throw new Error(`Unknown generator ${generator}. Available: ${GENERATORS.join(", ")}`);
  if (!Number.isInteger(seed) || seed < 0) throw new Error("seed must be a non-negative integer");
  if (!target && !save_blend) throw new Error("give target (.glb/.gltf) and/or save_blend (.blend)");
  const t = target ? checkTarget(ws, target) : null;
  let blendOut = null;
  if (save_blend) {
    blendOut = resolvePath(ws, save_blend);
    if (!blendOut.toLowerCase().endsWith(".blend")) throw new Error("save_blend must end in .blend");
    checkTarget(ws, blendOut.replace(/\.blend$/i, ".glb")); // same confinement rules as exports
    if (existsSync(blendOut) && !overwrite) throw new Error(`${blendOut} exists; pass overwrite to replace it`);
    mkdirSync(dirname(blendOut), { recursive: true });
  }
  mkdirSync(join(runtimeDir(ws), "tmp"), { recursive: true });
  const r = await runOp("procgen", { generator, seed, params, name, target: t?.abs, format: t?.format, save_blend: blendOut, tmp_root: join(runtimeDir(ws), "tmp") });
  recordHistory(ws, { kind: "blender", event: "procgen", generator, seed, target: t && store(ws, t.abs), blend: blendOut && store(ws, blendOut) });
  return { ...r, res_path: t ? toRes(ws, t.abs) : null };
}

// ---------------------------------------------------------------------------------------------
// Texture baking (10.4): the .blend is opened read-only in memory and never saved; PNG files go to
// the bake cache under .kie/blender/ (ignored by Godot and by git).

export const BAKE_CHANNELS = ["baseColor", "metallic", "roughness", "emissive", "alpha", "normal", "occlusion"];
export const BAKE_RESOLUTIONS = [64, 128, 256, 512, 1024, 2048, 4096];

/** Validate a bake configuration (shared by blender_bake and assets with "bake" in the manifest). */
export function checkBake(cfg) {
  if (cfg === true) return {};
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("bake must be true or an object");
  const known = ["resolution", "samples", "channels", "uv", "island_margin", "force"];
  const extra = Object.keys(cfg).filter((k) => !known.includes(k));
  if (extra.length) throw new Error(`unknown bake settings: ${extra.join(", ")} (known: ${known.join(", ")})`);
  if (cfg.resolution !== undefined && !BAKE_RESOLUTIONS.includes(cfg.resolution)) throw new Error(`bake resolution must be one of ${BAKE_RESOLUTIONS.join(", ")}`);
  if (cfg.samples !== undefined && !(Number.isInteger(cfg.samples) && cfg.samples >= 1 && cfg.samples <= 256)) throw new Error("bake samples must be an integer from 1 to 256");
  if (cfg.channels !== undefined) {
    if (!Array.isArray(cfg.channels) || !cfg.channels.length) throw new Error("bake channels must be a non-empty list");
    const bad = cfg.channels.filter((c) => !BAKE_CHANNELS.includes(c));
    if (bad.length) throw new Error(`unknown bake channels: ${bad.join(", ")} (known: ${BAKE_CHANNELS.join(", ")})`);
  }
  if (cfg.uv !== undefined && !["smart", "existing"].includes(cfg.uv)) throw new Error('bake uv must be "smart" (new non-overlapping layout) or "existing"');
  if (cfg.island_margin !== undefined && !(typeof cfg.island_margin === "number" && cfg.island_margin >= 0 && cfg.island_margin <= 0.25)) throw new Error("bake island_margin must be between 0 and 0.25");
  return cfg;
}

export const bakeRoot = (ws) => join(runtimeDir(ws), "bake-cache");

export async function bake(ws, blend, { objects, ...cfg } = {}) {
  const src = checkSource(ws, blend);
  const settings = checkBake(cfg);
  if (objects !== undefined && (!Array.isArray(objects) || objects.length > 500 || objects.some((o) => typeof o !== "string"))) throw new Error("objects must be a list of at most 500 names");
  mkdirSync(bakeRoot(ws), { recursive: true });
  writeFileSync(join(runtimeDir(ws), ".gdignore"), "");
  const r = await runOp("bake", { ...settings, objects, out_root: bakeRoot(ws) }, { blend: src, timeoutMs: 1800000 });
  recordHistory(ws, { kind: "blender", event: "bake", source: store(ws, src), ok: r.ok, objects: r.objects.length });
  for (const o of r.objects) o.folder = store(ws, o.folder);
  return r;
}
