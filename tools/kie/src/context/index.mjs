// Incremental project index: file hashes, languages, symbols, imports and term
// frequencies. Stored gzipped under .kie/index/. Re-indexes only files whose
// size or mtime changed and whose content hash differs.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, relative } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { detectLanguage, extractImports, extractSymbols } from "./languages.mjs";

export const INDEX_VERSION = 5;
const MAX_FILE_BYTES = 512 * 1024;
const ALWAYS_IGNORE = /(^|\/)(\.git|\.godot|\.import|\.kie|node_modules|\.scons_cache|__pycache__|\.vs|\.idea)(\/|$)/;

const STOP = new Set(
  ("the and for with that this from are was were not but have has had you your our its into than then them they there these those when what which while will would can could should may might must " +
    "also only just more most some such very each other over under about after before between because been being does did doing done get got let new old use used using via per out off one two all any how why who whom " +
    "fix fixed fixes add adds added make makes made update updates change changes changed remove removes removed after during now still when instead without within work works working should need needs dont doesnt no longer keep keeps first last same "+
    "true false null none void return const var let func function class self this static public private protected int float bool string auto struct if else elif").split(" "),
);

const REF_SKIP = new Set("print push_error push_warning assert len range str int float bool emit connect super self this return sizeof static_cast reinterpret_cast const_cast dynamic_cast memnew memdelete ERR_FAIL_COND ERR_FAIL_NULL ERR_FAIL_V ERR_FAIL_COND_V ERR_FAIL_INDEX ERR_FAIL_NULL_V require import export console Math Object Array String Number Promise JSON Error Map Set".split(" "));

/**
 * Identifiers a file uses: called names (name followed by "(") and capitalised type names.
 * Kept small; these become "uses" edges to the files that define them (a cheap call graph).
 */
export function extractRefs(text, ownSymbols) {
  const own = new Set(ownSymbols.map((s) => s.split("::").pop()));
  const out = new Set();
  const re = /\b([A-Za-z_][A-Za-z0-9_]{3,63})\s*(\(|::|\.)?/g;
  let m;
  while ((m = re.exec(text)) && out.size < 400) {
    const name = m[1];
    const capital = /^[A-Z][a-z0-9]+[A-Z]?/.test(name) && /[a-z]/.test(name);
    if (!m[2] && !capital) continue;
    if (m[2] === "." && !capital) continue;
    if (own.has(name) || REF_SKIP.has(name) || STOP.has(name.toLowerCase())) continue;
    out.add(name);
  }
  return [...out];
}

/** Split text into lowercase search terms: identifiers, their camel/snake parts. */
export function tokenize(text) {
  const out = [];
  const re = /[A-Za-z_][A-Za-z0-9_]{1,63}/g;
  let m;
  while ((m = re.exec(text))) {
    const word = m[0];
    const lower = word.toLowerCase();
    if (lower.length >= 3 && !STOP.has(lower)) out.push(lower);
    const parts = word
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[_\s]+/);
    if (parts.length > 1) {
      for (const p of parts) {
        const pl = p.toLowerCase();
        if (pl.length >= 3 && !STOP.has(pl) && pl !== lower) out.push(pl);
      }
    }
  }
  return out;
}

function listFiles(root) {
  try {
    const out = execFileSync("git", ["-C", root, "ls-files", "-co", "--exclude-standard", "-z"], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\0").filter(Boolean);
  } catch {
    // Not a Git repository: walk the tree.
    const files = [];
    const walk = (dir) => {
      for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (ALWAYS_IGNORE.test(rel)) continue;
        if (e.isDirectory()) walk(rel);
        else if (e.isFile()) files.push(rel);
      }
    };
    walk("");
    return files;
  }
}

export function indexPath(root) {
  return join(root, ".kie", "index", "index.json.gz");
}

export function loadIndex(root) {
  const p = indexPath(root);
  if (!existsSync(p)) return null;
  try {
    const idx = JSON.parse(gunzipSync(readFileSync(p)).toString("utf8"));
    return idx.version === INDEX_VERSION ? idx : null;
  } catch {
    return null; // Corrupt or old index: rebuilt from scratch.
  }
}

function saveIndex(root, idx) {
  const p = indexPath(root);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, gzipSync(JSON.stringify(idx), { level: 6 }));
}

function loadConfig(root) {
  try {
    return JSON.parse(readFileSync(join(root, ".kie", "context.json"), "utf8"));
  } catch {
    return {};
  }
}

/**
 * Build or update the index for `root`. Returns { index, stats }.
 * stats: files, indexed (re-parsed), reused, removed, skipped, ms.
 */
export function buildIndex(root, { log = () => {} } = {}) {
  const started = Date.now();
  const config = loadConfig(root);
  const ignore = (config.ignore ?? []).map((g) => new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*")));
  const prev = loadIndex(root);
  const files = {};
  const stats = { files: 0, indexed: 0, reused: 0, removed: 0, skipped: 0, ms: 0 };
  const byHash = new Map();
  if (prev) for (const [p, f] of Object.entries(prev.files)) byHash.set(f.h, f);

  for (const rel of listFiles(root)) {
    if (ALWAYS_IGNORE.test(rel) || ignore.some((re) => re.test(rel))) continue;
    const lang = detectLanguage(rel);
    if (!lang) continue;
    const abs = join(root, rel);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > MAX_FILE_BYTES) {
      stats.skipped++;
      continue;
    }
    const old = prev?.files[rel];
    if (old && old.s === st.size && old.m === Math.floor(st.mtimeMs)) {
      files[rel] = old;
      stats.reused++;
      continue;
    }
    const buf = readFileSync(abs);
    if (buf.includes(0)) {
      stats.skipped++;
      continue; // Binary.
    }
    const h = createHash("sha1").update(buf).digest("hex");
    const same = byHash.get(h);
    if (same && same.l === lang) {
      files[rel] = { ...same, m: Math.floor(st.mtimeMs), s: st.size };
      stats.reused++;
      continue;
    }
    const text = buf.toString("utf8");
    const tf = {};
    let len = 0;
    for (const t of tokenize(text)) {
      tf[t] = (tf[t] ?? 0) + 1;
      len++;
    }
    files[rel] = {
      h,
      m: Math.floor(st.mtimeMs),
      s: st.size,
      l: lang,
      n: text.split("\n").length,
      sym: extractSymbols(lang, text).map((s) => [s.name, s.kind, s.line]),
      imp: [...new Set(extractImports(lang, text))],
      ref: null,
      tf,
      len,
    };
    files[rel].ref = /^(gdscript|cpp|c|objcpp|csharp|python|javascript|typescript)$/.test(lang) ? extractRefs(text, files[rel].sym.map((x) => x[0])) : [];
    stats.indexed++;
  }
  if (prev) for (const p of Object.keys(prev.files)) if (!files[p]) stats.removed++;
  stats.files = Object.keys(files).length;
  const index = { version: INDEX_VERSION, root, built: new Date().toISOString(), files };
  saveIndex(root, index);
  stats.ms = Date.now() - started;
  log(`indexed ${stats.indexed}, reused ${stats.reused}, removed ${stats.removed}, skipped ${stats.skipped} in ${stats.ms} ms`);
  return { index, stats };
}

/**
 * Resolve raw import specifiers to indexed files. Returns { deps, rdeps } maps of path -> Set(path).
 * Godot res:// paths map to the project folder that holds project.godot.
 */
export function buildGraph(index) {
  const paths = Object.keys(index.files);
  const byBase = new Map();
  const classNames = new Map();
  const projectRoots = paths.filter((p) => p.endsWith("project.godot")).map((p) => posix.dirname(p));
  for (const p of paths) {
    const b = posix.basename(p);
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(p);
    const f = index.files[p];
    if (f.l === "gdscript") for (const [name, kind] of f.sym) if (kind === "class" && f.sym[0]?.[0] === name) classNames.set(name, p);
  }
  const deps = new Map();
  const rdeps = new Map();
  const link = (a, b) => {
    if (!b || a === b) return;
    if (!deps.has(a)) deps.set(a, new Set());
    deps.get(a).add(b);
    if (!rdeps.has(b)) rdeps.set(b, new Set());
    rdeps.get(b).add(a);
  };
  const resRoot = (from) => projectRoots.filter((r) => r === "." || from.startsWith(r + "/") || r === "").sort((a, b) => b.length - a.length)[0];
  for (const p of paths) {
    const f = index.files[p];
    for (const spec of f.imp) {
      let target = null;
      if (spec.startsWith("res://")) {
        const r = resRoot(p);
        const rel = spec.slice(6);
        target = r === undefined ? null : r === "." || r === "" ? rel : `${r}/${rel}`;
      } else if (/^\w+$/.test(spec) && classNames.has(spec)) {
        target = classNames.get(spec);
      } else if (spec.startsWith(".")) {
        const cand = posix.normalize(posix.join(posix.dirname(p), spec));
        for (const c of [cand, `${cand}.ts`, `${cand}.tsx`, `${cand}.js`, `${cand}.mjs`, `${cand}/index.ts`, `${cand}/index.js`]) {
          if (index.files[c]) {
            target = c;
            break;
          }
        }
        if (!target && /\.js$/.test(cand) && index.files[cand.replace(/\.js$/, ".ts")]) target = cand.replace(/\.js$/, ".ts");
      } else if (f.l === "cpp" || f.l === "c" || f.l === "objcpp") {
        const local = posix.normalize(posix.join(posix.dirname(p), spec));
        if (index.files[local]) target = local;
        else if (index.files[spec]) target = spec;
        else {
          const cands = byBase.get(posix.basename(spec)) ?? [];
          target = cands.find((c) => c.endsWith("/" + spec)) ?? (cands.length === 1 ? cands[0] : null);
        }
      } else if (f.l === "python") {
        const asPath = spec.replace(/\./g, "/");
        target = index.files[`${asPath}.py`] ? `${asPath}.py` : index.files[`${asPath}/__init__.py`] ? `${asPath}/__init__.py` : null;
      }
      if (target && index.files[target]) link(p, target);
    }
  }
  // Uses graph: a file uses a name that exactly one or two files define (names defined more
  // widely are too ambiguous to be an edge). This approximates a call/type-use graph.
  const definers = new Map();
  for (const p of paths)
    for (const [name, kind] of index.files[p].sym) {
      if (kind === "variable" || kind === "macro" && name.length < 6) continue;
      const k = name.split("::").pop();
      if (k.length < 4) continue;
      if (!definers.has(k)) definers.set(k, new Set());
      definers.get(k).add(p);
    }
  const uses = new Map();
  const usedBy = new Map();
  const edge = (m, a, b, name) => {
    if (!m.has(a)) m.set(a, new Map());
    const t = m.get(a);
    if (!t.has(b)) t.set(b, []);
    if (t.get(b).length < 4) t.get(b).push(name);
  };
  for (const p of paths) {
    for (const name of index.files[p].ref ?? []) {
      const d = definers.get(name);
      if (!d || d.size > 2) continue;
      // Two definers: only an edge to the one this file imports; otherwise it's ambiguous.
      const targets = d.size === 1 ? d : [...d].filter((q) => deps.get(p)?.has(q));
      for (const q of targets) {
        if (q === p) continue;
        edge(uses, p, q, name);
        edge(usedBy, q, p, name);
      }
    }
  }
  return { deps, rdeps, uses, usedBy };
}
