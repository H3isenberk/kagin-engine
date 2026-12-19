// KIE Asset Compiler (3.1), Budget Guardian (3.6), LOD scenes for Godot (3.3) and import tracking
// (3.8). Blender work happens in one separate Blender process per asset (op "build").
//
//   <ws>/.kie/assets.json            manifest: profile + assets (tracked)
//   <ws>/.kie/asset-budgets.json     optional budget overrides (tracked)
//   <ws>/.kie/blender/asset-cache.json  content keys for incremental builds (ignored)
//   <ws>/.kie/blender/exports.jsonl     export history: every build, hashes, sizes (ignored)
//   <ws>/.kie/blender/reports/<id>.json last full report per asset (ignored)
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { recordHistory } from "../knowledge/knowledge.mjs";
import { findProject, readJson } from "../project.mjs";
import { bakeRoot, checkBake, findBlender, resolvePath, runOp, checkSource, checkTarget } from "./blender.mjs";
import { parseContainer, validateGltf } from "./gltf.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const rt = (ws) => join(ws, ".kie", "blender");

// ---------------------------------------------------------------------------------------------
// Budgets

/** Starting points, not measurements: tune them with real profiling on the target machine. */
export const BUDGET_PROFILES = {
  "intel-mbp-2019-dev": {
    description: "Low-resource development profile: 2019 Intel MacBook Pro (i9-9980HK, 16 GB, Radeon Pro 5500M) and older gaming PCs. Starting values, not measured on that Mac.",
    categories: {
      prop: { tris: 3000, verts: 4000, material_slots: 2, texture_max: 1024, texture_vram_mb: 8, collision_verts: 32, export_kb: 1024, lod_required_above_tris: 2000, draw_calls: 2 },
      vehicle: { tris: 8000, verts: 10000, material_slots: 4, texture_max: 2048, texture_vram_mb: 16, collision_verts: 48, export_kb: 4096, lod_required_above_tris: 4000, draw_calls: 4 },
      building: { tris: 20000, verts: 26000, material_slots: 4, texture_max: 2048, texture_vram_mb: 32, collision_verts: 64, export_kb: 10240, lod_required_above_tris: 6000, draw_calls: 4 },
      hero: { tris: 15000, verts: 20000, material_slots: 4, texture_max: 2048, texture_vram_mb: 32, collision_verts: 64, export_kb: 8192, lod_required_above_tris: 5000, draw_calls: 4 },
    },
  },
  "desktop-high": {
    description: "Current desktop GPUs (8 GB+ VRAM). Starting values.",
    categories: {
      prop: { tris: 12000, verts: 16000, material_slots: 3, texture_max: 2048, texture_vram_mb: 32, collision_verts: 64, export_kb: 4096, lod_required_above_tris: 6000, draw_calls: 3 },
      vehicle: { tris: 40000, verts: 50000, material_slots: 6, texture_max: 4096, texture_vram_mb: 96, collision_verts: 64, export_kb: 16384, lod_required_above_tris: 15000, draw_calls: 6 },
      building: { tris: 80000, verts: 100000, material_slots: 6, texture_max: 4096, texture_vram_mb: 128, collision_verts: 128, export_kb: 32768, lod_required_above_tris: 20000, draw_calls: 6 },
      hero: { tris: 60000, verts: 80000, material_slots: 6, texture_max: 4096, texture_vram_mb: 128, collision_verts: 128, export_kb: 32768, lod_required_above_tris: 20000, draw_calls: 6 },
    },
  },
};

export function budgetFor(ws, profile, category) {
  const custom = readJson(join(ws, ".kie", "asset-budgets.json"), {});
  const profiles = { ...BUDGET_PROFILES, ...(custom.profiles ?? {}) };
  const p = profiles[profile];
  if (!p) throw new Error(`Unknown budget profile ${profile}. Known: ${Object.keys(profiles).join(", ")}`);
  const b = p.categories[category];
  if (!b) throw new Error(`Profile ${profile} has no category ${category}. Known: ${Object.keys(p.categories).join(", ")}`);
  return { profile, category, ...b };
}

/** Compare a build result with a budget. Returns rows with value, limit and verdict. */
export function checkBudget(build, validation, budget) {
  const rows = [];
  const add = (metric, value, limit, note) => {
    if (limit === undefined || value === undefined || value === null) return;
    rows.push({ metric, value, limit, ok: value <= limit, ...(note ? { note } : {}) });
  };
  const objs = build.analysis?.objects ?? [];
  const tris = validation?.stats?.render_triangles ?? objs.reduce((s, o) => s + o.tris, 0);
  add("triangles", tris, budget.tris, "drawn triangles exported, after modifiers (collision-only meshes excluded)");
  add("vertices", validation?.stats?.vertices, budget.verts, "exported (split by UV seams and hard edges)");
  add("material_slots", Math.max(0, ...objs.map((o) => o.material_slots)), budget.material_slots);
  add("draw_calls", validation?.stats?.render_primitives, budget.draw_calls, "per instance: one per mesh primitive");
  if (build.bake) {
    // Baked assets ship the baked textures, not the source material's images.
    const baked = build.bake.objects.flatMap((o) => Object.values(o.channels).filter((c) => c.baked));
    add("texture_max_size", Math.max(0, ...baked.map((c) => Math.max(...c.size))), budget.texture_max, "baked textures");
    add("texture_vram_mb", +(build.bake.estimated_vram_bytes / 1048576).toFixed(2), budget.texture_vram_mb, "baked textures; estimate: RGBA8 with mipmaps, before GPU compression");
  } else {
    const imgs = (build.materials?.materials ?? []).flatMap((m) => m.images);
    add("texture_max_size", Math.max(0, ...imgs.map((i) => Math.max(...i.size))), budget.texture_max);
    add("texture_vram_mb", +((build.materials?.estimated_texture_vram_bytes ?? 0) / 1048576).toFixed(2), budget.texture_vram_mb, "estimate: RGBA8 with mipmaps, before GPU compression");
  }
  for (const c of build.collision ?? []) add(`collision_verts:${c.object}`, c.verts, budget.collision_verts);
  add("export_kb", Math.round((build.export?.bytes ?? 0) / 1024), budget.export_kb);
  if (budget.lod_required_above_tris !== undefined && tris > budget.lod_required_above_tris) {
    rows.push({ metric: "lods", value: build.lods?.files?.length ?? 0, limit: ">= 1", ok: Boolean(build.lods?.files?.length), note: `required above ${budget.lod_required_above_tris} triangles` });
  }
  return { ok: rows.every((r) => r.ok), rows };
}

// ---------------------------------------------------------------------------------------------
// Manifest

const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

/** File names that work on macOS, Windows and Linux alike (the project is shared between them). */
export function portableName(path) {
  for (const part of path.replace(/^res:\/\//, "").split(/[\\/]/)) {
    if (!part || part === "." || part === "..") continue;
    if (/^[A-Za-z]:$/.test(part)) continue; // drive letter of an absolute Windows path
    if (/[<>:"|?*\x00-\x1f]/.test(part)) return `"${part}" contains a character Windows does not allow (< > : " | ? *)`;
    if (RESERVED.test(part)) return `"${part}" is a reserved device name on Windows`;
    if (/[. ]$/.test(part)) return `"${part}" ends with a dot or space, which Windows strips`;
  }
  return null;
}

const isNum = (v, lo, hi) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;

/** Reject settings that would make Blender work for hours, produce nonsense, or crash mid-build. */
export function checkAsset(a) {
  const fail = (m) => {
    throw new Error(`asset ${a?.id}: ${m}`);
  };
  if (!a || typeof a !== "object") throw new Error("asset must be an object");
  if (!ID.test(a.id ?? "")) throw new Error(`asset id ${a.id} must be lowercase letters, digits, - or _`);
  if (typeof a.source !== "string" || typeof a.target !== "string" || !a.source || !a.target) fail("needs source and target");
  const pn = portableName(a.target);
  if (pn) fail(`target ${pn}`);
  if (a.objects !== undefined && (!Array.isArray(a.objects) || !a.objects.length || a.objects.length > 500 || a.objects.some((o) => typeof o !== "string" || !o))) fail("objects must be a list of 1 to 500 object names");
  if (a.category !== undefined && typeof a.category !== "string") fail("category must be a string");
  if (a.timeout_ms !== undefined && !isNum(a.timeout_ms, 1000, 3600000)) fail("timeout_ms must be between 1000 and 3600000");
  if (a.collision !== undefined) {
    const c = a.collision;
    if (!c || typeof c !== "object") fail("collision must be an object");
    if (c.mode !== undefined && !["box", "convex", "mesh"].includes(c.mode)) fail("collision mode must be box, convex or mesh");
    if (c.max_hull_verts !== undefined && !(Number.isInteger(c.max_hull_verts) && c.max_hull_verts >= 4 && c.max_hull_verts <= 255)) fail("collision max_hull_verts must be an integer from 4 to 255");
    if (c.target_tris !== undefined && !(Number.isInteger(c.target_tris) && c.target_tris >= 4 && c.target_tris <= 100000)) fail("collision target_tris must be an integer from 4 to 100000");
  }
  if (a.lods !== undefined) {
    const l = a.lods;
    if (!l || typeof l !== "object" || !Array.isArray(l.levels) || !l.levels.length || l.levels.length > 6) fail("lods.levels must be a list of 1 to 6 levels");
    for (const lv of l.levels) {
      const hasRatio = lv && lv.ratio !== undefined;
      const hasTris = lv && lv.max_tris !== undefined;
      if (!lv || typeof lv !== "object" || hasRatio === hasTris) fail("each LOD level needs exactly one of ratio or max_tris");
      if (hasRatio && !(isNum(lv.ratio, 0.001, 0.999))) fail("LOD ratio must be above 0 and below 1");
      if (hasTris && !(Number.isInteger(lv.max_tris) && lv.max_tris >= 4 && lv.max_tris <= 10000000)) fail("LOD max_tris must be an integer of at least 4");
    }
    if (l.distances !== undefined) {
      if (!Array.isArray(l.distances) || l.distances.length !== l.levels.length) fail("lods.distances needs one distance per level");
      l.distances.forEach((d, i) => {
        if (!isNum(d, 0.01, 1e6) || (i > 0 && d <= l.distances[i - 1])) fail("lods.distances must be positive and increasing");
      });
    }
  }
  if (a.bake !== undefined && a.bake !== false) {
    try {
      checkBake(a.bake);
    } catch (e) {
      fail(e.message);
    }
  }
  return a;
}

/** Files an asset writes, lower-cased (macOS and Windows file systems ignore case). */
function plannedOutputs(a) {
  const t = a.target.replace(/^res:\/\//, "").replace(/\\/g, "/").toLowerCase();
  const base = t.replace(/\.(glb|gltf)$/, "");
  const ext = t.slice(base.length);
  const outs = [t];
  if (ext === ".gltf") outs.push(base + ".bin");
  if (a.lods?.levels) {
    a.lods.levels.forEach((_, i) => outs.push(`${base}_lod${i + 1}${ext}`));
    if (a.lods.scene !== false) outs.push(`${base}_lods.tscn`);
  }
  return outs;
}

function checkManifest(m) {
  if (!m || typeof m !== "object" || Array.isArray(m) || (m.assets !== undefined && !Array.isArray(m.assets))) throw new Error(".kie/assets.json must be an object with an assets list");
  const ids = new Set();
  const owners = new Map();
  for (const a of m.assets ?? []) {
    checkAsset(a);
    if (ids.has(a.id)) throw new Error(`duplicate asset id ${a.id}`);
    ids.add(a.id);
    for (const o of plannedOutputs(a)) {
      if (owners.has(o)) throw new Error(`assets ${owners.get(o)} and ${a.id} would both write ${o} (file names are compared without letter case)`);
      owners.set(o, a.id);
    }
  }
  return m;
}

export function readManifest(ws) {
  return checkManifest(readJson(join(ws, ".kie", "assets.json"), null) ?? { profile: "intel-mbp-2019-dev", assets: [] });
}

function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function addAsset(ws, asset) {
  const m = readManifest(ws);
  checkAsset(asset);
  checkSource(ws, asset.source);
  checkTarget(ws, asset.target, asset.format);
  // Validate the whole new manifest before anything is written: a rejected asset changes nothing.
  const next = checkManifest({ ...m, assets: [...(m.assets ?? []).filter((a) => a.id !== asset.id), asset] });
  mkdirSync(join(ws, ".kie"), { recursive: true });
  writeAtomic(join(ws, ".kie", "assets.json"), JSON.stringify(next, null, 2) + "\n");
  return asset;
}

const sha = (data) => createHash("sha256").update(data).digest("hex");

/** SHA-256 of a file read in 1 MB pieces: a 2 GB .blend must not be loaded into memory at once. */
export function shaFile(path) {
  const h = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}

const hashMemo = new Map();
/** shaFile, remembered per path + size + mtime within this process (status checks many assets). */
function shaCached(path) {
  const st = statSync(path);
  const k = `${path}|${st.size}|${st.mtimeMs}|${st.ino}`;
  if (!hashMemo.has(k)) hashMemo.set(k, shaFile(path));
  return hashMemo.get(k);
}

const CODE_FILES = ["kie_blender.py", "kie_assets.py", "kie_bake.py"];

/** Everything that can change the output: source bytes, asset config, KIE's Blender code, Blender version. */
function contentKey(ws, asset, blenderVersion) {
  const src = checkSource(ws, asset.source);
  const code = CODE_FILES.map((f) => readFileSync(join(HERE, f))).join("\n");
  return sha([shaCached(src), JSON.stringify(asset), sha(code), blenderVersion].join("|"));
}

const outputsOf = (ws, rec) => (rec?.outputs ?? []).map((o) => ({ ...o, abs: join(ws, o.path) }));

// ---------------------------------------------------------------------------------------------
// LOD scene for Godot: the full mesh plus each LOD, switched by visibility ranges

/** Godot's node name for a glTF node name: characters Godot forbids in node names become "_". */
export const godotNodeName = (n) => String(n).replace(/[.:@/"%]/g, "_");

/** Where each named glTF node ends up below the imported scene's root in Godot ("Parent/Child").
 * Godot makes the names of siblings unique by appending a number; such nodes are left out here
 * because their final name cannot be known without Godot (the caller reports them). */
export function godotNodePaths(gltfPath) {
  const { json } = parseContainer(gltfPath);
  const nodes = json.nodes ?? [];
  const out = new Map();
  const ambiguous = [];
  const walk = (ids, prefix) => {
    const seen = new Map();
    for (const i of ids) seen.set(godotNodeName(nodes[i]?.name ?? ""), (seen.get(godotNodeName(nodes[i]?.name ?? "")) ?? 0) + 1);
    for (const i of ids) {
      const n = nodes[i];
      if (!n) continue;
      const name = godotNodeName(n.name ?? "");
      if (!name || seen.get(name) > 1) {
        ambiguous.push(n.name ?? `#${i}`);
        continue;
      }
      const path = prefix ? `${prefix}/${name}` : name;
      if (n.mesh !== undefined && !out.has(n.name)) out.set(n.name, path);
      walk(n.children ?? [], path);
    }
  };
  walk(json.scenes?.[json.scene ?? 0]?.nodes ?? [], "");
  return { paths: out, ambiguous };
}

function lodScene(ws, asset, build) {
  const proj = findProject(ws);
  if (!proj || !build.lods?.files?.length) return null;
  const target = resolvePath(ws, asset.target);
  const res = (abs) => "res://" + relative(proj, abs).split(sep).join("/");
  const levels = [{ file: target, suffix: "" }, ...build.lods.files.map((f) => ({ file: f.path, suffix: `_LOD${f.level}` }))];
  const dist = asset.lods.distances ?? levels.slice(1).map((_, i) => 20 * 2 ** i);
  const objs = build.lods.report.map((r) => r.object);
  const lines = [`[gd_scene load_steps=${levels.length + 1} format=3]`, ""];
  levels.forEach((l, i) => lines.push(`[ext_resource type="PackedScene" path="${res(l.file)}" id="${i + 1}"]`));
  lines.push("", `[node name="${asset.id}_lods" type="Node3D"]`);
  const unresolved = [];
  levels.forEach((l, i) => {
    lines.push("", `[node name="LOD${i}" parent="." instance=ExtResource("${i + 1}")]`);
    // Node paths come from the exported file itself: objects with a parent sit deeper in the
    // imported scene, and Godot renames "Cube.001" to "Cube_001".
    const { paths } = godotNodePaths(l.file);
    for (const o of objs) {
      const p = paths.get(`${o}${l.suffix}`);
      if (!p) {
        unresolved.push(`${o}${l.suffix}`);
        continue;
      }
      const cut = p.lastIndexOf("/");
      lines.push("", `[node name="${p.slice(cut + 1)}" parent="${cut < 0 ? `LOD${i}` : `LOD${i}/${p.slice(0, cut)}`}"]`);
      if (i > 0) lines.push(`visibility_range_begin = ${dist[i - 1]}`);
      if (i < levels.length - 1) lines.push(`visibility_range_end = ${dist[i]}`);
    }
  });
  const out = join(dirname(target), `${basename(target).replace(/\.(glb|gltf)$/i, "")}_lods.tscn`);
  const text = lines.join("\n") + "\n";
  const changed = !existsSync(out) || readFileSync(out, "utf8") !== text;
  if (changed) writeAtomic(out, text);
  return { path: out, changed, unresolved };
}

// ---------------------------------------------------------------------------------------------
// Build

const upToDate = (outs) => outs.length && outs.every((o) => existsSync(o.abs) && shaCached(o.abs) === o.sha256);

/** One build per workspace at a time: two builds would race on the cache file and on outputs.
 * The lock names its owner; a lock whose process is gone (crash, kill) is taken over. */
function acquireLock(ws) {
  const path = join(rt(ws), "build.lock");
  mkdirSync(rt(ws), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const owner = readJson(path, null);
      let alive = false;
      if (owner?.pid && owner.pid !== process.pid) {
        try {
          process.kill(owner.pid, 0);
          alive = true;
        } catch (err) {
          alive = err.code === "EPERM";
        }
      }
      if (owner?.pid === process.pid) alive = true;
      if (alive) throw new Error(`Another asset build is running in this workspace (process ${owner.pid}, started ${owner.time}). Wait for it, or remove .kie/blender/build.lock if that process is not a KIE build.`);
      rmSync(path, { force: true }); // stale: owner is gone
    }
  }
  throw new Error("could not take .kie/blender/build.lock");
}

/** Remove export temp folders left by a Blender that was killed mid-export. Only folders KIE
 * created (.kie-export-*) inside its own tmp folder, and only when older than an hour, so an
 * export that is running right now (for example from an open Blender window) is not touched. */
export function sweepTemp(ws, maxAgeMs = 3600000) {
  const dir = join(rt(ws), "tmp");
  const removed = [];
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith(".kie-export-")) continue;
    try {
      if (Date.now() - statSync(join(dir, e.name)).mtimeMs < maxAgeMs) continue;
      rmSync(join(dir, e.name), { recursive: true, force: true });
      removed.push(e.name);
    } catch {
      /* in use or already gone */
    }
  }
  return removed;
}

/** Delete files a previous build wrote that this build no longer produces (LOD levels removed
 * from the config, a renamed target). A file whose bytes differ from what KIE wrote is not
 * KIE's any more: it is kept and reported. */
function removeStale(ws, previous, current) {
  const keep = new Set(current.map((o) => o.path));
  const removed = [];
  const kept = [];
  for (const o of previous ?? []) {
    if (keep.has(o.path)) continue;
    const abs = join(ws, o.path);
    if (!existsSync(abs)) continue;
    if (shaFile(abs) !== o.sha256) {
      kept.push({ path: o.path, reason: "changed since KIE wrote it" });
      continue;
    }
    unlinkSync(abs);
    removed.push(o.path);
    if (existsSync(abs + ".import")) {
      unlinkSync(abs + ".import");
      removed.push(o.path + ".import");
    }
  }
  return { removed, kept };
}

export async function buildAsset(ws, asset, { force = false, profile } = {}) {
  const b = findBlender();
  if (!b) throw new Error("Blender not found (kie blender status).");
  checkAsset(asset);
  const cachePath = join(rt(ws), "asset-cache.json");
  let key = contentKey(ws, asset, b.version);
  const prev = readJson(cachePath, {})[asset.id];
  if (!force && prev?.key === key && upToDate(outputsOf(ws, prev))) return { id: asset.id, skipped: "up to date", outputs: prev.outputs };
  const src = checkSource(ws, asset.source);
  const t = checkTarget(ws, asset.target, asset.format);
  const release = acquireLock(ws);
  try {
    mkdirSync(join(rt(ws), "tmp"), { recursive: true });
    writeFileSync(join(rt(ws), "tmp", ".gdignore"), "");
    sweepTemp(ws);
    const bake = asset.bake ? checkBake(asset.bake) : null;
    if (bake) mkdirSync(bakeRoot(ws), { recursive: true });
    const sourceBefore = shaCached(src);
    const build = await runOp(
      "build",
      { target: t.abs, format: t.format, objects: asset.objects, collision: asset.collision, lods: asset.lods, bake, bake_root: bake ? bakeRoot(ws) : undefined, apply_modifiers: asset.apply_modifiers ?? true, animations: asset.animations ?? true, intersections: asset.intersections ?? false, max_material_slots: asset.max_material_slots, tmp_root: join(rt(ws), "tmp") },
      { blend: src, timeoutMs: asset.timeout_ms ?? (bake ? 1800000 : 600000) },
    );
    // The source must be exactly what was hashed: if the artist saved while Blender was reading
    // it, the outputs may be from either version, so the build is not recorded as current.
    const sourceAfter = shaFile(src);
    const sourceMoved = sourceAfter !== sourceBefore;
    if (sourceMoved) key = "source changed during build";
    const validation = validateGltf(t.abs);
    const lodValidation = (build.lods?.files ?? []).map((f) => ({ level: f.level, ...validateGltf(f.path) }));
    const lodTscn = asset.lods && asset.lods.scene !== false ? lodScene(ws, asset, build) : null;
    const prof = profile ?? asset.profile ?? readManifest(ws).profile ?? "intel-mbp-2019-dev";
    const budget = checkBudget(build, validation, budgetFor(ws, prof, asset.category ?? "prop"));
    const outputs = [...build.export.files, ...(build.lods?.files ?? []).flatMap((f) => f.files)].map((f) => ({ path: relative(ws, f.path).split(sep).join("/"), sha256: f.sha256, bytes: f.bytes, changed: f.replaced }));
    if (lodTscn) outputs.push({ path: relative(ws, lodTscn.path).split(sep).join("/"), sha256: shaFile(lodTscn.path), bytes: statSync(lodTscn.path).size, changed: lodTscn.changed, generated: "lod_scene" });
    const stale = removeStale(ws, prev?.outputs, outputs);
    const warnings = [];
    if (sourceMoved) warnings.push("the source .blend changed while it was being built: build again");
    if (lodTscn?.unresolved.length) warnings.push(`LOD scene: no unique node for ${lodTscn.unresolved.join(", ")} (duplicate sibling names in the export); these objects have no visibility range`);
    for (const k of stale.kept) warnings.push(`${k.path} is no longer produced by this asset but was kept: ${k.reason}`);
    const report = {
      id: asset.id,
      time: new Date().toISOString(),
      key,
      source: { path: asset.source, sha256: sourceAfter },
      blender: b.version,
      ok: validation.valid && lodValidation.every((v) => v.valid) && build.analysis.ok && budget.ok && (build.bake?.ok ?? true) && !sourceMoved,
      validation,
      lod_validation: lodValidation,
      analysis: { ok: build.analysis.ok, counts: build.analysis.counts, issues: build.analysis.issues },
      materials: build.materials,
      bake: build.bake ?? null,
      collision: build.collision ?? null,
      lods: build.lods?.report ?? null,
      lod_scene: lodTscn ? relative(ws, lodTscn.path).split(sep).join("/") : null,
      budget: { profile: prof, category: asset.category ?? "prop", ...budget },
      outputs,
      removed_stale: stale.removed,
      warnings,
      changed: outputs.some((o) => o.changed) || stale.removed.length > 0,
      blender_ms: build.ms,
    };
    mkdirSync(join(rt(ws), "reports"), { recursive: true });
    writeAtomic(join(rt(ws), "reports", `${asset.id}.json`), JSON.stringify(report, null, 2));
    appendFileSync(join(rt(ws), "exports.jsonl"), JSON.stringify({ time: report.time, id: asset.id, source_sha256: report.source.sha256, ok: report.ok, changed: report.changed, outputs: outputs.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })) }) + "\n");
    // Re-read under the lock: another process may have built a different asset meanwhile.
    const cache = readJson(cachePath, {});
    cache[asset.id] = { key, outputs };
    writeAtomic(cachePath, JSON.stringify(cache, null, 2));
    recordHistory(ws, { kind: "blender", event: "asset-build", id: asset.id, ok: report.ok, changed: report.changed });
    return summarize(report);
  } finally {
    release();
  }
}

export function summarize(r) {
  return {
    id: r.id,
    ok: r.ok,
    changed: r.changed,
    outputs: r.outputs.map((o) => o.path),
    triangles: r.validation.stats?.render_triangles,
    collision_triangles: r.validation.stats?.collision_only_triangles,
    gltf_valid: r.validation.valid,
    gltf_errors: r.validation.errors.slice(0, 5),
    geometry: r.analysis.counts,
    geometry_errors: r.analysis.issues.filter((i) => i.severity === "error").slice(0, 10),
    materials: r.materials?.summary,
    material_problems: (r.materials?.materials ?? []).flatMap((m) => m.problems.map((p) => `${m.name}: ${p}`)).slice(0, 10),
    collision: r.collision?.map((c) => ({ object: c.collision_object, mode: c.mode, verts: c.verts })),
    lods: r.lods?.map((l) => ({ object: l.object, levels: l.levels.map((x) => ({ level: x.level, tris: x.tris, rel_error: x.surface_error?.relative_max })) })),
    lod_scene: r.lod_scene,
    bake: r.bake ? { ok: r.bake.ok, resolution: r.bake.resolution, objects: r.bake.objects.map((o) => ({ object: o.object, cached: o.cached, textures: Object.entries(o.channels).filter(([, c]) => c.baked).map(([k]) => k), constants: Object.entries(o.channels).filter(([, c]) => !c.baked).map(([k]) => k), uv_coverage: o.uv.coverage, problems: o.problems })) } : undefined,
    removed_stale: r.removed_stale?.length ? r.removed_stale : undefined,
    warnings: r.warnings?.length ? r.warnings : undefined,
    budget_failures: r.budget.rows.filter((x) => !x.ok),
    report: `.kie/blender/reports/${r.id}.json`,
  };
}

export async function buildAll(ws, { force = false, id = null } = {}) {
  const m = readManifest(ws);
  const results = [];
  for (const a of m.assets ?? []) {
    if (id && a.id !== id) continue;
    try {
      results.push(await buildAsset(ws, a, { force, profile: m.profile }));
    } catch (e) {
      // One broken asset does not stop the others; the previous outputs stay in place.
      results.push({ id: a.id, ok: false, error: e.message });
    }
  }
  if (id && !results.length) throw new Error(`No asset ${id} in .kie/assets.json`);
  return { results, built: results.filter((r) => !r.skipped && !r.error).length, skipped: results.filter((r) => r.skipped).length, failed: results.filter((r) => r.error || r.ok === false).length };
}

export function assetStatus(ws) {
  const m = readManifest(ws);
  const cache = readJson(join(rt(ws), "asset-cache.json"), {});
  const b = findBlender();
  return (m.assets ?? []).map((a) => {
    const rec = cache[a.id];
    let state = "never built";
    if (rec) {
      const outs = outputsOf(ws, rec);
      let key = null;
      try {
        key = b ? contentKey(ws, a, b.version) : null;
      } catch (e) {
        state = `source error: ${e.message}`;
      }
      if (!upToDate(outs)) state = "outputs changed or missing";
      else if (key && key !== rec.key) state = "stale";
      else if (key) state = "up to date";
    }
    const report = readJson(join(rt(ws), "reports", `${a.id}.json`), null);
    return { id: a.id, source: a.source, target: a.target, state, last_ok: report?.ok ?? null, last_build: report?.time ?? null };
  });
}

export function assetHistory(ws, id, limit = 20) {
  const p = join(rt(ws), "exports.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => !id || e.id === id).slice(-limit);
}

/** Remove generated files of an asset (LOD files and LOD scene; the main export only with all=true). */
export function cleanAsset(ws, id, { all = false } = {}) {
  const cachePath = join(rt(ws), "asset-cache.json");
  const cache = readJson(cachePath, {});
  const rec = cache[id];
  if (!rec) return { removed: [] };
  const m = readManifest(ws).assets.find((a) => a.id === id);
  const main = m ? relative(ws, resolvePath(ws, m.target)).split(sep).join("/") : null;
  const removed = [];
  for (const o of rec.outputs) {
    const isMain = o.path === main || (main && o.path === main.replace(/\.gltf$/i, ".bin"));
    if (isMain && !all) continue;
    const abs = join(ws, o.path);
    for (const f of [abs, abs + ".import"]) {
      if (existsSync(f)) {
        unlinkSync(f);
        removed.push(relative(ws, f));
      }
    }
  }
  delete cache[id];
  writeAtomic(cachePath, JSON.stringify(cache, null, 2));
  return { removed };
}

// ---------------------------------------------------------------------------------------------
// Godot import completion (3.8): has Godot imported the current bytes of this file?

export function importStatus(ws, path) {
  const proj = findProject(ws);
  if (!proj) throw new Error("No Godot project (project.godot) in this workspace.");
  const abs = resolvePath(ws, path);
  if (!existsSync(abs)) return { path, state: "missing" };
  const md5 = createHash("md5").update(readFileSync(abs)).digest("hex");
  const imp = join(`${abs}.import`);
  if (!existsSync(imp)) return { path, state: "not imported", note: "Godot has not scanned this file yet (focus the KIE editor, or run the editor with --import)." };
  const text = readFileSync(imp, "utf8");
  const dest = text.match(/^path(?:\.[a-z0-9]+)?="(res:\/\/\.godot\/imported\/[^"]+)"/m)?.[1];
  if (!dest) return { path, state: "unknown", note: "no imported path in the .import file" };
  const md5File = join(proj, dest.slice("res://".length).replace(/\.[^.]+$/, ".md5"));
  const recorded = existsSync(md5File) ? readFileSync(md5File, "utf8").match(/source_md5="([0-9a-f]+)"/)?.[1] : null;
  if (!recorded) return { path, state: "pending", note: "import metadata not written yet" };
  return { path, state: recorded === md5 ? "imported" : "pending", source_md5: md5, imported_md5: recorded };
}

/** Assets that were built once but are no longer in the manifest: remove their records and the
 * files KIE generated for them. Files edited since KIE wrote them are kept and listed. */
export function pruneAssets(ws) {
  const cachePath = join(rt(ws), "asset-cache.json");
  const cache = readJson(cachePath, {});
  const ids = new Set((readManifest(ws).assets ?? []).map((a) => a.id));
  const live = new Set(Object.entries(cache).filter(([id]) => ids.has(id)).flatMap(([, rec]) => (rec.outputs ?? []).map((o) => o.path)));
  const result = { pruned: [], removed: [], kept: [], temp_removed: sweepTemp(ws) };
  for (const [id, rec] of Object.entries(cache)) {
    if (ids.has(id)) continue;
    const r = removeStale(ws, (rec.outputs ?? []).filter((o) => !live.has(o.path)), []);
    result.removed.push(...r.removed);
    result.kept.push(...r.kept);
    rmSync(join(rt(ws), "reports", `${id}.json`), { force: true });
    delete cache[id];
    result.pruned.push(id);
  }
  if (result.pruned.length) writeAtomic(cachePath, JSON.stringify(cache, null, 2));
  return result;
}
