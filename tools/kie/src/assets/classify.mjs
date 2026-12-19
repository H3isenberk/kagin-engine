// Asset classifier: reads a folder of game assets and writes ONE index file somewhere else.
// It never renames, moves or edits an asset. Everything it says comes from paths, names, file
// headers and text references; tags are labelled "inferred", references carry how they were found.
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { kieHome } from "../skills/skills.mjs";

const KINDS = {
  model: ["glb", "gltf", "fbx", "obj", "blend", "dae"],
  texture: ["png", "jpg", "jpeg", "webp", "exr", "hdr", "tga", "psd"],
  vector: ["svg"],
  audio: ["wav", "ogg", "mp3", "flac"],
  font: ["ttf", "otf", "woff", "woff2"],
};
const KIND_OF = new Map(Object.entries(KINDS).flatMap(([k, exts]) => exts.map((e) => [e, k])));
const SKIP = new Set([".git", ".godot", "node_modules", "build", ".claude", ".kie", "__pycache__"]);
const TEXT_EXT = new Set(["tscn", "tres", "gd", "json", "cfg", "gdshader", "godot", "cs", "md"]);

// Keyword -> tag. Matched against whole name tokens, so "car" does not match "carrier".
const TAGS = {
  building: ["bld", "building", "tower", "hangar", "store", "house", "housing", "court", "settlement", "center", "centre", "depot", "factory", "barracks", "shelter", "hall", "lab", "clinic", "farm", "mill", "plant", "station", "warehouse", "bunker", "wall", "gate"],
  vehicle: ["car", "veh", "vehicle", "truck", "carrier", "freight", "tank", "apc", "jeep", "bus", "van", "convoy", "drone", "helicopter", "aircraft", "ship", "boat"],
  nature: ["tree", "spruce", "maple", "pine", "oak", "bush", "rock", "ground", "terrain", "grass", "river", "water", "hill", "forest"],
  road: ["road", "bend", "bridge", "street", "junction", "crossing", "rail", "path", "lane"],
  character: ["chr", "character", "unit", "soldier", "worker", "civilian", "hero", "npc", "crew", "squad"],
  military: ["mil", "defence", "defense", "turret", "gun", "artillery", "radar", "ops", "weapon", "missile"],
  industry: ["ind", "power", "generator", "pump", "pipe", "refinery", "mine", "crane", "silo", "reactor", "turbine"],
  prop: ["prop", "crate", "barrel", "fence", "lamp", "sign", "bench", "container", "debris"],
  ui: ["ui", "icon", "button", "panel", "cursor", "logo", "hud", "badge", "frame"],
  texture_map: ["albedo", "basecolor", "normal", "roughness", "metallic", "orm", "ao", "emissive", "atlas", "tex", "mask"],
  stage: ["stage", "stages", "construction", "scaffold", "foundation"],
};
const TAG_OF = new Map(Object.entries(TAGS).flatMap(([t, words]) => words.map((w) => [w, t])));

function walk(dir, out, depth = 0) {
  if (depth > 16) return;
  let list;
  try {
    list = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of list) {
    if (e.isSymbolicLink()) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP.has(e.name)) walk(p, out, depth + 1);
    } else if (e.isFile()) out.push(p);
  }
}

function head(file, bytes) {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

export function imageSize(file, ext) {
  try {
    if (ext === "png") {
      const b = head(file, 24);
      if (b.length >= 24 && b.readUInt32BE(12) === 0x49484452) return [b.readUInt32BE(16), b.readUInt32BE(20)];
    } else if (ext === "jpg" || ext === "jpeg") {
      const b = head(file, 262144);
      let i = 2;
      while (i + 9 < b.length && b[i] === 0xff) {
        const marker = b[i + 1];
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
        i += 2 + b.readUInt16BE(i + 2);
      }
    }
  } catch {
    /* unreadable header: no size */
  }
  return null;
}

/** Mesh, material and triangle counts from a .glb's JSON chunk (indices only; no geometry is decoded). */
export function glbInfo(file) {
  try {
    const h = head(file, 20);
    if (h.length < 20 || h.readUInt32LE(0) !== 0x46546c67 || h.readUInt32LE(16) !== 0x4e4f534a) return null;
    const len = h.readUInt32LE(12);
    if (len > 32 * 1024 * 1024) return null;
    const json = JSON.parse(head(file, 20 + len).subarray(20).toString("utf8"));
    let triangles = 0;
    for (const m of json.meshes ?? []) {
      for (const p of m.primitives ?? []) {
        const acc = json.accessors?.[p.indices ?? p.attributes?.POSITION];
        if (acc && (p.mode ?? 4) === 4) triangles += Math.floor(acc.count / 3);
      }
    }
    return { meshes: json.meshes?.length ?? 0, materials: json.materials?.length ?? 0, images: json.images?.length ?? 0, triangles };
  } catch {
    return null;
  }
}

/** pack_subject_variant_lodN_vNNN -> parts. Works on any name; missing parts stay null. */
export function parseName(file) {
  const stem = basename(file, extname(file));
  const tokens = stem.toLowerCase().split(/[_\-. ]+/).filter(Boolean);
  let lod = null;
  let version = null;
  const rest = [];
  for (const t of tokens) {
    let m;
    if ((m = /^lod(\d+)$/.exec(t))) lod = Number(m[1]);
    else if ((m = /^v(\d{2,4})$/.exec(t))) version = Number(m[1]);
    else rest.push(t);
  }
  // A bare trailing number (name_0, name_1, name_2) is treated as a level only when no lodN exists.
  let level = null;
  if (lod === null && rest.length > 1 && /^\d$/.test(rest[rest.length - 1])) level = Number(rest.pop());
  return { tokens: rest, lod, level, version, subject: rest.join("_") };
}

function tagsFor(tokens, relPath) {
  const tags = new Set();
  for (const t of [...tokens, ...relPath.toLowerCase().split(/[\\/]/).slice(0, -1)]) {
    const tag = TAG_OF.get(t);
    if (tag) tags.add(tag);
  }
  return [...tags].sort();
}

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

export function classify(dir, { maxTexture = 4096 } = {}) {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Not a folder: ${dir}`);
  const files = [];
  walk(root, files);
  const assets = [];
  const texts = [];
  for (const f of files) {
    const ext = extname(f).slice(1).toLowerCase();
    if (KIND_OF.has(ext)) assets.push({ file: f, ext });
    else if (TEXT_EXT.has(ext) && statSync(f).size < 4 * 1024 * 1024) texts.push(f);
  }

  // References: an exact res:// (or relative) path in a text file, or only the asset's name.
  const corpus = texts.map((f) => ({ rel: relative(root, f).split(sep).join("/"), text: readFileSync(f, "utf8") }));
  const projects = files.filter((f) => basename(f) === "project.godot").map((f) => dirname(f));
  const resPath = (f) => {
    const p = projects.filter((d) => f.startsWith(d + sep)).sort((a, b) => b.length - a.length)[0];
    return p ? "res://" + relative(p, f).split(sep).join("/") : null;
  };

  const bySize = new Map();
  const out = [];
  for (const a of assets) {
    const st = statSync(a.file);
    const rel = relative(root, a.file).split(sep).join("/");
    const name = parseName(a.file);
    const parts = rel.split("/");
    const e = {
      path: rel,
      kind: KIND_OF.get(a.ext),
      ext: a.ext,
      bytes: st.size,
      subject: name.subject,
      lod: name.lod ?? name.level,
      version: name.version,
      pack: name.tokens[0] ?? null,
      group: parts.length > 1 ? parts.slice(0, -1).join("/") : ".",
      stage: parts.includes("candidates") ? "candidate" : parts.includes("reference") ? "reference" : "in-use-folder",
      tags_inferred: tagsFor(name.tokens, rel),
      res_path: resPath(a.file),
      signals: [],
    };
    if (e.kind === "texture") {
      const size = imageSize(a.file, a.ext);
      if (size) {
        e.width = size[0];
        e.height = size[1];
        if (Math.max(...size) > maxTexture) e.signals.push(`oversize texture ${size[0]}x${size[1]}`);
        if (size.some((n) => (n & (n - 1)) !== 0)) e.signals.push("not power of two");
      }
    } else if (a.ext === "glb") {
      const g = glbInfo(a.file);
      if (g) Object.assign(e, g);
      else e.signals.push("unreadable glb header");
    }
    if (e.res_path && !existsSync(a.file + ".import") && e.kind !== "font" && a.ext !== "blend") e.signals.push("no .import file (never imported by Godot)");
    const refs = [];
    let nameOnly = 0;
    const file = basename(a.file);
    for (const c of corpus) {
      if ((e.res_path && c.text.includes(e.res_path)) || c.text.includes(rel)) refs.push(c.rel);
      else if (c.text.includes(file) || (e.subject.length >= 6 && c.text.includes(e.subject))) nameOnly++;
    }
    e.referenced_by = refs.slice(0, 20);
    e.reference = refs.length ? "path" : nameOnly ? "name-only" : "none";
    if (!bySize.has(st.size)) bySize.set(st.size, []);
    bySize.get(st.size).push({ e, file: a.file });
    out.push(e);
  }

  // Exact duplicates: only files that share a size are hashed.
  const dupGroups = [];
  for (const group of bySize.values()) {
    if (group.length < 2) continue;
    const byHash = new Map();
    for (const g of group) {
      const h = sha(g.file);
      g.e.sha256 = h;
      if (!byHash.has(h)) byHash.set(h, []);
      byHash.get(h).push(g.e);
    }
    for (const same of byHash.values()) {
      if (same.length < 2) continue;
      dupGroups.push({ bytes: same[0].bytes, paths: same.map((x) => x.path) });
      for (const x of same) x.duplicate_of = same.map((y) => y.path).filter((p) => p !== x.path);
    }
  }

  // LOD sets: the same subject in one folder; gaps and triangle counts that do not fall.
  const sets = new Map();
  for (const e of out) {
    if (e.kind !== "model" || e.lod === null) continue;
    const key = `${e.group}|${e.subject}|${e.ext}`;
    if (!sets.has(key)) sets.set(key, []);
    sets.get(key).push(e);
  }
  const lodIssues = [];
  for (const [key, set] of sets) {
    set.sort((a, b) => a.lod - b.lod);
    const levels = set.map((x) => x.lod);
    const missing = [];
    for (let i = 0; i <= levels[levels.length - 1]; i++) if (!levels.includes(i)) missing.push(i);
    const rising = set.some((x, i) => i > 0 && x.triangles !== undefined && set[i - 1].triangles !== undefined && x.triangles > set[i - 1].triangles);
    if (missing.length || rising) {
      const issue = { set: key.split("|").slice(0, 2).join("/"), levels, missing, triangles: set.map((x) => x.triangles ?? null), problem: missing.length ? "missing level" : "a lower level has more triangles than the one above it" };
      lodIssues.push(issue);
      for (const x of set) x.signals.push(`LOD set: ${issue.problem}`);
    }
  }

  const count = (key) => {
    const m = {};
    for (const e of out) for (const v of Array.isArray(e[key]) ? e[key] : [e[key] ?? "(none)"]) m[v] = (m[v] ?? 0) + 1;
    return Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]));
  };
  const dupBytes = dupGroups.reduce((s, g) => s + g.bytes * (g.paths.length - 1), 0);
  return {
    schema: "kie-asset-index/1",
    root,
    generated: new Date().toISOString(),
    read_only: "No asset was renamed, moved or changed. Tags are inferred from names and folders; references are text matches, not engine load graphs.",
    summary: {
      assets: out.length,
      bytes: out.reduce((s, e) => s + e.bytes, 0),
      by_kind: count("kind"),
      by_pack: count("pack"),
      by_tag: count("tags_inferred"),
      by_stage: count("stage"),
      by_reference: count("reference"),
      untagged: out.filter((e) => !e.tags_inferred.length).length,
      duplicate_groups: dupGroups.length,
      duplicate_files: dupGroups.reduce((s, g) => s + g.paths.length - 1, 0),
      duplicate_bytes: dupBytes,
      lod_sets: sets.size,
      lod_issues: lodIssues.length,
      with_signals: out.filter((e) => e.signals.length).length,
      triangles_total: out.reduce((s, e) => s + (e.triangles ?? 0), 0),
    },
    duplicates: dupGroups,
    lod_issues: lodIssues,
    assets: out,
  };
}

/** Where the index goes by default: KIE's home, never the scanned folder. */
export function defaultIndexPath(dir) {
  const root = resolve(dir);
  const id = createHash("sha256").update(root).digest("hex").slice(0, 8);
  return join(kieHome(), "asset-index", `${basename(root)}-${id}.json`);
}

export function writeIndex(index, outFile) {
  const out = resolve(outFile);
  if (out === index.root || out.startsWith(index.root + sep)) throw new Error("The index must be written outside the scanned folder: assets stay untouched.");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(index, null, 1));
  return out;
}

const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
const top = (obj, n = 8) => Object.entries(obj).slice(0, n).map(([k, v]) => `${k} ${v}`).join(", ");

export function renderIndex(ix, outFile = null) {
  const s = ix.summary;
  const lines = [
    `Asset index for ${ix.root}`,
    `${s.assets} assets, ${mb(s.bytes)}. Kinds: ${top(s.by_kind)}.`,
    `Packs (first name part): ${top(s.by_pack, 10)}.`,
    `Tags (inferred): ${top(s.by_tag, 12)}; untagged ${s.untagged}.`,
    `Folders by role: ${top(s.by_stage)}.`,
    `References: ${top(s.by_reference)} (path = exact path in a scene/script/data file; name-only = only the name appears; none = no text mention).`,
    `Exact duplicates: ${s.duplicate_files} extra file(s) in ${s.duplicate_groups} group(s), ${mb(s.duplicate_bytes)}.`,
    `LOD sets: ${s.lod_sets}, with problems: ${s.lod_issues}. Triangles in all .glb files: ${s.triangles_total}.`,
    `Assets with a quality signal: ${s.with_signals}.`,
  ];
  if (outFile) lines.push(`Index written to ${outFile}`);
  lines.push(ix.read_only);
  return lines.join("\n");
}
