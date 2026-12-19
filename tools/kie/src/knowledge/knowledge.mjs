// Kagin Project Intelligence: persistent, revision-aware project knowledge, and the
// Time Machine (one append-only engineering history).
//
// Each entry is a JSON file in .kie/knowledge/ (meant to be committed with the project):
//   { id, kind, title, body, files: { path: sha1 }, revision, created, updated, status, supersedes }
// An entry is STALE when any linked file changed (hash differs) or vanished since it was
// written. Stale entries are always labelled stale and never presented as current fact.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tokenize } from "../context/index.mjs";
import { gitHead } from "../project.mjs";

export const KINDS = ["architecture", "rule", "decision", "design", "mechanic", "lore", "asset-convention", "bug", "test-result", "performance-baseline", "history", "note", "failed-approach", "procedure", "episode"];

// Kagin Memory Architecture: every kind belongs to one memory layer.
export const LAYERS = {
  architectural: ["architecture", "rule"],
  semantic: ["mechanic", "lore", "asset-convention", "note"],
  design: ["design", "decision"],
  procedural: ["procedure"],
  episodic: ["episode", "history", "test-result"],
  failure: ["failed-approach", "bug"],
  performance: ["performance-baseline"],
};
export const layerOf = (kind) => Object.keys(LAYERS).find((l) => LAYERS[l].includes(kind)) ?? "semantic";
// Kinds that steer architecture: when an agent writes them they stay "proposed" until a person confirms.
const NEEDS_PERSON = new Set(["architecture", "rule", "decision", "design"]);

const dirOf = (root) => join(root, ".kie", "knowledge");
const sha1 = (buf) => createHash("sha1").update(buf).digest("hex");

function fileHash(root, rel) {
  try {
    return sha1(readFileSync(join(root, rel)));
  } catch {
    return null;
  }
}

export function recordHistory(root, event) {
  try {
    mkdirSync(join(root, ".kie"), { recursive: true });
    appendFileSync(join(root, ".kie", "history.jsonl"), JSON.stringify({ time: new Date().toISOString(), revision: gitHead(root), ...event }) + "\n");
  } catch {
    /* history is best effort; never blocks work */
  }
}

export function readHistory(root, { kind = null, limit = 50, since = null } = {}) {
  const p = join(root, ".kie", "history.jsonl");
  if (!existsSync(p)) return [];
  const out = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (kind && e.kind !== kind) continue;
      if (since && e.time < since) continue;
      out.push(e);
    } catch {
      /* skip corrupt line */
    }
  }
  return out.slice(-limit);
}

export function addKnowledge(root, { kind = "note", title, body, files = [], supersedes = null, author = "person", evidence = [], tags = [], locked = false }) {
  if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
  if (!title || !body) throw new Error("title and body are required");
  if (title.length > 200 || body.length > 20000) throw new Error("title at most 200 and body at most 20000 characters");
  const linked = {};
  for (const f of files) {
    if (f.includes("..") || f.startsWith("/")) throw new Error(`Linked files must be project-relative: ${f}`);
    const h = fileHash(root, f);
    if (!h) throw new Error(`Linked file not found: ${f}`);
    linked[f] = h;
  }
  if (supersedes) {
    const old = getKnowledge(root, supersedes);
    if (old?.locked && author !== "person") throw new Error(`${supersedes} is locked: only a person can supersede it.`);
  }
  const now = new Date().toISOString();
  const id = `${kind}-${sha1(title + now).slice(0, 8)}`;
  const status = author !== "person" && NEEDS_PERSON.has(kind) ? "proposed" : "active";
  const entry = { id, kind, layer: layerOf(kind), title, body, files: linked, revision: gitHead(root), created: now, updated: now, status, supersedes, locked: Boolean(locked && author === "person"), tags, provenance: { author, evidence }, revisions: [] };
  mkdirSync(dirOf(root), { recursive: true });
  writeFileSync(join(dirOf(root), `${id}.json`), JSON.stringify(entry, null, 2) + "\n");
  if (supersedes) {
    const old = getKnowledge(root, supersedes);
    if (old) {
      old.status = "superseded";
      old.superseded_by = id;
      old.updated = now;
      writeFileSync(join(dirOf(root), `${old.id}.json`), JSON.stringify(old, null, 2) + "\n");
    }
  }
  recordHistory(root, { kind: "knowledge", action: "add", id, title });
  return entry;
}

export function getKnowledge(root, id) {
  try {
    return JSON.parse(readFileSync(join(dirOf(root), `${id}.json`), "utf8"));
  } catch {
    return null;
  }
}

/** Attach freshness: { stale: bool, changed: [paths] } computed from current file hashes. */
export function freshness(root, entry) {
  const changed = [];
  for (const [f, h] of Object.entries(entry.files ?? {})) if (fileHash(root, f) !== h) changed.push(f);
  return { stale: changed.length > 0, changed };
}

export function listKnowledge(root, { kind = null, includeSuperseded = false } = {}) {
  const d = dirOf(root);
  if (!existsSync(d)) return [];
  const out = [];
  for (const f of readdirSync(d).filter((x) => x.endsWith(".json")).sort()) {
    try {
      const e = JSON.parse(readFileSync(join(d, f), "utf8"));
      if (kind && e.kind !== kind) continue;
      if (!includeSuperseded && e.status === "superseded") continue;
      out.push({ ...e, ...freshness(root, e) });
    } catch {
      /* corrupt entry: reported by `kie doctor` */
    }
  }
  return out;
}

/** BM25-lite keyword search over knowledge. Stale entries are returned but labelled. */
export function searchKnowledge(root, query, { limit = 8, kind = null, layer = null } = {}) {
  const q = new Set(tokenize(query));
  const entries = listKnowledge(root, { kind }).filter((e) => !layer || (e.layer ?? layerOf(e.kind)) === layer);
  const scored = entries
    .map((e) => {
      const terms = tokenize(`${e.title} ${e.title} ${e.body} ${Object.keys(e.files).join(" ")}`);
      let s = 0;
      for (const t of terms) if (q.has(t)) s += 1;
      return { e, s: s / Math.sqrt(terms.length + 1) };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map(({ e, s }) => ({
    id: e.id,
    kind: e.kind,
    layer: e.layer ?? layerOf(e.kind),
    title: e.title,
    status: e.stale ? `STALE: ${e.changed.join(", ")} changed since this was written; verify against the code` : e.status === "proposed" ? "proposed by an agent, not confirmed by a person" : "current",
    author: e.provenance?.author ?? "person",
    body: e.body,
    files: Object.keys(e.files),
    revision: e.revision,
    score: +s.toFixed(3),
  }));
}

/** Re-verify an entry against current files (a person or agent confirmed it is still true). */
export function reconfirmKnowledge(root, id) {
  const e = getKnowledge(root, id);
  if (!e) throw new Error(`No knowledge entry ${id}`);
  for (const f of Object.keys(e.files)) {
    const h = fileHash(root, f);
    if (h) e.files[f] = h;
    else delete e.files[f];
  }
  e.revision = gitHead(root);
  e.updated = new Date().toISOString();
  writeFileSync(join(dirOf(root), `${id}.json`), JSON.stringify(e, null, 2) + "\n");
  recordHistory(root, { kind: "knowledge", action: "reconfirm", id });
  return e;
}


/** A person edits an entry: the old text is kept in revisions (inspectable history). */
export function editKnowledge(root, id, { title, body, status, locked } = {}, { author = "person" } = {}) {
  const e = getKnowledge(root, id);
  if (!e) throw new Error(`No knowledge entry ${id}`);
  if (e.locked && author !== "person") throw new Error(`${id} is locked: only a person can edit it.`);
  if (status && author !== "person") throw new Error("Only a person can change an entry's status.");
  (e.revisions ??= []).push({ time: e.updated, title: e.title, body: e.body, status: e.status, revision: e.revision });
  if (title) e.title = title;
  if (body) e.body = body;
  if (status) e.status = status;
  if (locked !== undefined) e.locked = Boolean(locked);
  e.updated = new Date().toISOString();
  e.revision = gitHead(root);
  writeFileSync(join(dirOf(root), `${id}.json`), JSON.stringify(e, null, 2) + "\n");
  recordHistory(root, { kind: "knowledge", action: "edit", id, author });
  return e;
}

/**
 * Memory as it was at a point in time (temporal memory): entries created by then, with the
 * text and status they had then (from revisions), and supersession as of then.
 */
/**
 * Automatic episodic and failure memory. Written by KIE itself (author "kie"), never by a model,
 * from facts it observed: a task finished or failed, an experiment reached a verdict.
 * Files that do not exist in the workspace (e.g. only on a task branch) are skipped.
 */
export function recordEpisode(root, { kind = "episode", title, body, files = [], evidence = [], tags = [] }) {
  try {
    const existing = files.filter((f) => !f.includes("..") && !f.startsWith("/") && fileHash(root, f)).slice(0, 20);
    return addKnowledge(root, { kind, title: title.slice(0, 200), body: body.slice(0, 4000), files: existing, author: "kie", evidence, tags: [...tags, "auto"] });
  } catch {
    return null; // memory capture must never break the operation that triggered it
  }
}
export function memoryAsOf(root, time) {
  const d = dirOf(root);
  if (!existsSync(d)) return [];
  const all = readdirSync(d).filter((x) => x.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(d, f), "utf8")));
  const out = [];
  for (const e of all) {
    if (e.created > time) continue;
    let view = { ...e };
    // Each revision holds the text that was replaced; the replacement happened at the next revision's time.
    const later = (e.revisions ?? []).filter((r, i) => (e.revisions[i + 1]?.time ?? e.updated) > time);
    // The first revision recorded after `time` holds the text that was current at `time`.
    const firstAfter = (e.revisions ?? []).find((r, i) => {
      const next = e.revisions[i + 1]?.time ?? e.updated;
      return r.time <= time && next > time;
    });
    if (e.updated > time && firstAfter) view = { ...view, title: firstAfter.title, body: firstAfter.body, status: firstAfter.status };
    const supersededThen = all.some((x) => x.supersedes === e.id && x.created <= time);
    if (supersededThen) continue;
    out.push({ id: view.id, kind: view.kind, layer: view.layer ?? layerOf(view.kind), title: view.title, status: view.status, body: view.body, edits_after: later.length });
  }
  return out;
}

/**
 * Memory for a task, for the context compiler: current entries first; stale ones only as a
 * warning (never as fact); proposed ones marked. Failed approaches are always surfaced when they
 * touch the same files, so agents do not repeat them.
 */
export function memoryForTask(root, task, files = [], { limit = 6 } = {}) {
  const hits = searchKnowledge(root, task, { limit: 20 });
  const fileSet = new Set(files);
  const byFile = listKnowledge(root).filter((e) => Object.keys(e.files ?? {}).some((f) => fileSet.has(f)) && (e.layer ?? layerOf(e.kind)) === "failure");
  const seen = new Set();
  const out = [];
  for (const e of [...byFile.map((x) => ({ ...x, files: Object.keys(x.files), status: x.stale ? `STALE: ${x.changed.join(", ")} changed since this was written; verify against the code` : "current", via: "same files" })), ...hits.map((h) => ({ ...h, via: "text match" }))]) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}
