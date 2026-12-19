// Singularity: a bounded improvement report. It runs KIE's read-only analysers (health, scene
// checks, asset index), turns their findings into at most `limit` ranked proposals and stops.
// It never edits the project: every proposal is a suggestion for a person or a reviewed agent task.
// Bounds: number of proposals, wall-clock budget per analyser, and a fixed list of sources.
import { health } from "../immune/immune.mjs";
import { spectre } from "../spectre/spectre.mjs";
import { classify } from "../assets/classify.mjs";

const WEIGHT = { error: 100, warning: 40, note: 10, info: 10 };
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

function fromHealth(h) {
  return h.findings.map((f) => ({
    source: "health",
    severity: f.severity,
    title: `${f.area}: ${f.message}`,
    evidence: f.evidence ?? null,
    action: f.action ?? "review",
    basis: "measured",
  }));
}

function fromSpectre(r) {
  // One proposal per (check, scene): fifty identical findings in a scene are one piece of work.
  const groups = new Map();
  for (const f of r.findings) {
    const key = `${f.check}|${f.scene}`;
    const g = groups.get(key) ?? { ...f, count: 0, nodes: [] };
    g.count++;
    if (f.node && g.nodes.length < 5) g.nodes.push(f.node);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({
    source: "spectre",
    severity: g.severity,
    title: `${g.scene}: ${g.check}${g.count > 1 ? ` (${g.count} nodes)` : ""}`,
    evidence: g.nodes.length ? g.nodes.join(", ") : g.message,
    action: g.message,
    basis: "static",
  }));
}

function fromAssets(ix) {
  const s = ix.summary;
  const out = [];
  if (s.duplicate_files > 0) {
    out.push({ source: "assets", severity: s.duplicate_bytes > 50 * 1048576 ? "warning" : "note", title: `${s.duplicate_files} exact duplicate asset file(s), ${mb(s.duplicate_bytes)}`, evidence: ix.duplicates.slice(0, 3).map((d) => d.paths.join(" = ")).join("; "), action: "decide which copy is the source; removing files is a person's decision", basis: "measured", weight: s.duplicate_bytes / 1048576 });
  }
  if (s.lod_issues > 0) {
    out.push({ source: "assets", severity: "warning", title: `${s.lod_issues} LOD set(s) with a missing or inverted level`, evidence: ix.lod_issues.slice(0, 5).map((l) => l.set).join(", "), action: "regenerate the missing level or drop the gap in the loader", basis: "measured", weight: s.lod_issues });
  }
  const oversize = ix.assets.filter((a) => a.signals.some((x) => x.startsWith("oversize")));
  if (oversize.length) {
    out.push({ source: "assets", severity: "warning", title: `${oversize.length} texture(s) larger than 4096 px`, evidence: oversize.slice(0, 5).map((a) => `${a.path} ${a.width}x${a.height}`).join(", "), action: "downscale or split; check the memory budget of the target machine", basis: "measured", weight: oversize.length });
  }
  const unimported = ix.assets.filter((a) => a.signals.some((x) => x.includes(".import")));
  if (unimported.length) {
    out.push({ source: "assets", severity: "note", title: `${unimported.length} asset(s) inside a Godot project were never imported`, evidence: unimported.slice(0, 5).map((a) => a.path).join(", "), action: "open the project in the editor once, or remove files that are not meant to ship", basis: "measured", weight: unimported.length / 10 });
  }
  const none = s.by_reference.none ?? 0;
  if (none > 0) {
    out.push({ source: "assets", severity: "note", title: `${none} asset(s) have no text reference`, evidence: "paths built at run time are not seen by this check", action: "confirm with a play session or a load log before treating any of them as unused", basis: "heuristic", weight: Math.min(none / 50, 20) });
  }
  return out;
}

/**
 * @param {string} root workspace
 * @param {{limit?: number, budgetMs?: number, sources?: string[]}} opts
 */
export function singularity(root, { limit = 10, budgetMs = 20000, sources = ["health", "spectre", "assets"] } = {}) {
  limit = Math.max(1, Math.min(50, Math.floor(limit)));
  const started = Date.now();
  const ran = [];
  const proposals = [];
  const RUN = { health: () => fromHealth(health(root)), spectre: () => fromSpectre(spectre(root)), assets: () => fromAssets(classify(root)) };
  for (const name of sources) {
    if (!RUN[name]) {
      ran.push({ source: name, status: "unknown source, skipped" });
      continue;
    }
    if (Date.now() - started > budgetMs) {
      ran.push({ source: name, status: "skipped: time budget used up" });
      continue;
    }
    const t = Date.now();
    try {
      const found = RUN[name]();
      proposals.push(...found);
      ran.push({ source: name, status: "ok", findings: found.length, ms: Date.now() - t });
    } catch (e) {
      ran.push({ source: name, status: `failed: ${String(e.message).slice(0, 160)}`, ms: Date.now() - t });
    }
  }
  for (const p of proposals) p.score = Math.round((WEIGHT[p.severity] ?? 10) + Math.min(p.weight ?? 0, 30) - (p.basis === "heuristic" ? 5 : 0));
  proposals.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  const kept = proposals.slice(0, limit).map(({ weight, ...p }, i) => ({ rank: i + 1, ...p }));
  return {
    schema: "kie-singularity/1",
    workspace: root,
    bounds: { limit, budget_ms: budgetMs, sources },
    sources: ran,
    found: proposals.length,
    dropped: Math.max(0, proposals.length - kept.length),
    proposals: kept,
    applied: 0,
    note: "Report only: no project file was changed (KIE's own cache under .kie/ may be refreshed). 'measured' and 'static' come from files as they are; 'heuristic' may be wrong. Each proposal needs a person's decision or a reviewed task.",
    ms: Date.now() - started,
  };
}

export function renderSingularity(r) {
  const lines = [`Singularity: ${r.proposals.length} proposal(s) of ${r.found} finding(s) (limit ${r.bounds.limit}), ${r.ms} ms. No project file was changed.`];
  for (const s of r.sources) lines.push(`  source ${s.source}: ${s.status}${s.findings !== undefined ? `, ${s.findings} finding(s)` : ""}`);
  for (const p of r.proposals) lines.push(`${p.rank}. [${p.severity}, ${p.basis}, score ${p.score}] ${p.title}\n     evidence: ${p.evidence ?? "-"}\n     action: ${p.action}`);
  if (r.dropped) lines.push(`${r.dropped} lower-ranked finding(s) left out by the limit.`);
  return lines.join("\n");
}
