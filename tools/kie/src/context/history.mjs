// Change history as a retrieval signal: which files change together, and which files are
// being worked on. Read from `git log` once per HEAD and cached under .kie/index/.
// Evidence only: co-change says two files were committed together before, not that they
// depend on each other.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

const MAX_COMMITS = 1500;
const MAX_FILES_PER_COMMIT = 30; // larger commits are renames, formatting or merges: no signal

function git(root, args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

/**
 * { head, commits, changes: Map(path -> weighted count), co: Map(path -> Map(path -> weight)) }.
 * Recent commits weigh more (half-life 200 commits). Returns null outside a Git repository.
 */
export function loadHistory(root, { cache = true, maxCommits = MAX_COMMITS } = {}) {
  let head;
  try { head = git(root, ["rev-parse", "HEAD"]).trim(); } catch { return null; }
  const p = join(root, ".kie", "index", "history.json.gz");
  if (cache && existsSync(p)) {
    try {
      const j = JSON.parse(gunzipSync(readFileSync(p)).toString("utf8"));
      if (j.head === head && j.v === 1) return hydrate(j);
    } catch { /* rebuilt below */ }
  }
  let log;
  try { log = git(root, ["log", "--no-merges", `-n${maxCommits}`, "--name-only", "--format=%x1e%H"]); } catch { return null; }
  const commits = [];
  for (const rec of log.split("\x1e")) {
    const lines = rec.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const files = lines.slice(1);
    if (files.length <= MAX_FILES_PER_COMMIT) commits.push(files);
  }
  const j = { v: 1, head, commits };
  if (cache) {
    try { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, gzipSync(JSON.stringify(j))); } catch { /* cache is optional */ }
  }
  return hydrate(j);
}

function hydrate(j) {
  const changes = new Map(), co = new Map();
  j.commits.forEach((files, i) => {
    const w = Math.pow(0.5, i / 200);
    for (const f of files) changes.set(f, (changes.get(f) ?? 0) + w);
    if (files.length < 2) return;
    const pw = w / Math.sqrt(files.length - 1);
    for (const a of files) {
      let m = co.get(a);
      if (!m) co.set(a, (m = new Map()));
      for (const b of files) if (a !== b) m.set(b, (m.get(b) ?? 0) + pw);
    }
  });
  return { head: j.head, commits: j.commits.length, changes, co };
}

/** Files that changed together with `path`, strongest first: [{ path, strength }] with strength in 0..1. */
export function coChanged(history, path, limit = 8) {
  const m = history?.co.get(path);
  if (!m) return [];
  const base = history.changes.get(path) || 1;
  return [...m].map(([p, w]) => ({ path: p, strength: Math.min(1, w / base) })).sort((a, b) => b.strength - a.strength || a.path.localeCompare(b.path)).slice(0, limit);
}
