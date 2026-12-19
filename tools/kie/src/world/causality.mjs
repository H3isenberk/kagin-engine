// KIE Causality Engine. Answers "why did this happen?" from a world trace.
//
// Three kinds of evidence, never mixed up:
//   recorded    - parent links the simulation itself wrote ("B happened because of A").
//   statistical - correlations between event counts and a series (lagged). Not causes.
//   hypothesis  - left to a person or model; this module never produces them.
import { events as findEvents } from "./trace.mjs";

const brief = (e) => {
  const o = { id: e.id, t: e.t, type: e.type, sys: e.sys };
  if (e.data?.entity ?? e.entity) o.entity = e.data?.entity ?? e.entity;
  if (e.r === "transfer") Object.assign(o, { resource: e.res, amount: e.amount, from: e.from, to: e.to });
  if (e.r === "decision") Object.assign(o, { actor: e.actor, inputs: e.inputs, outputs: e.outputs });
  if (e.r === "change") Object.assign(o, { field: e.field, old: e.old, new: e.new });
  return o;
};

/** Resolve a target: an event id, or the first/last event matching {type, entity, from, to}. */
export function resolveTarget(t, target) {
  if (typeof target === "number") return t.events.get(target) ?? null;
  const found = findEvents(t, { ...target, limit: 1e9 }).events;
  if (!found.length) return null;
  return target.pick === "first" ? found[0] : found[found.length - 1];
}

/**
 * Walk recorded parents of an event. Returns the causal ancestry as nodes and edges, the root
 * causes (ancestors with no parents), a per-system/type summary and a readable chain.
 */
export function why(t, target, { depth = 25, limit = 400 } = {}) {
  const start = resolveTarget(t, target);
  if (!start) return { evidence: "recorded", found: false, message: "No matching event in the trace." };
  const seen = new Map([[start.id, 0]]);
  const edges = [];
  const missing = new Set();
  const queue = [start.id];
  while (queue.length && seen.size < limit) {
    const id = queue.shift();
    const e = t.events.get(id);
    const d = seen.get(id);
    if (d >= depth) continue;
    for (const p of e.parents ?? []) {
      if (!t.events.has(p)) {
        missing.add(p);
        continue;
      }
      edges.push([p, id]);
      if (!seen.has(p)) {
        seen.set(p, d + 1);
        queue.push(p);
      }
    }
  }
  const nodes = [...seen.keys()].map((id) => ({ ...brief(t.events.get(id)), depth: seen.get(id) }));
  const roots = nodes.filter((n) => !(t.events.get(n.id).parents ?? []).some((p) => t.events.has(p)));
  const bySys = {};
  const byType = {};
  for (const n of nodes) {
    if (n.id === start.id) continue;
    bySys[n.sys] = (bySys[n.sys] ?? 0) + 1;
    byType[n.type] = (byType[n.type] ?? 0) + 1;
  }
  // One representative chain: follow the earliest parent each step.
  const chain = [];
  let cur = start;
  for (let i = 0; cur && i < depth; i++) {
    chain.push(brief(cur));
    const ps = (cur.parents ?? []).map((p) => t.events.get(p)).filter(Boolean);
    cur = ps.sort((a, b) => a.t - b.t || a.id - b.id)[0];
  }
  return {
    evidence: "recorded",
    found: true,
    target: brief(start),
    ancestors: nodes.length - 1,
    truncated: seen.size >= limit,
    missing_parents: [...missing].slice(0, 20),
    contributing_systems: bySys,
    contributing_types: byType,
    root_causes: roots.map((r) => ({ id: r.id, t: r.t, type: r.type, sys: r.sys, entity: r.entity })).slice(0, 20),
    chain: chain.reverse(),
    nodes: nodes.slice(0, 100),
    edges: edges.slice(0, 200),
    note: "Links are those recorded by the simulation. Events it did not record as parents may also matter.",
  };
}

/** Recorded consequences (descendants) of an event. */
export function consequences(t, target, { depth = 25, limit = 400 } = {}) {
  const start = resolveTarget(t, target);
  if (!start) return { evidence: "recorded", found: false };
  const seen = new Map([[start.id, 0]]);
  const queue = [start.id];
  while (queue.length && seen.size < limit) {
    const id = queue.shift();
    if (seen.get(id) >= depth) continue;
    for (const c of t.children.get(id) ?? []) {
      if (!seen.has(c)) {
        seen.set(c, seen.get(id) + 1);
        queue.push(c);
      }
    }
  }
  const nodes = [...seen.keys()].filter((id) => id !== start.id).map((id) => ({ ...brief(t.events.get(id)), depth: seen.get(id) }));
  const byType = {};
  for (const n of nodes) byType[n.type] = (byType[n.type] ?? 0) + 1;
  return { evidence: "recorded", found: true, target: brief(start), descendants: nodes.length, by_type: byType, nodes: nodes.slice(0, 100), truncated: seen.size >= limit };
}

function pearson(a, b) {
  const n = a.length;
  if (n < 3) return null;
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : null;
}

/**
 * Why did a series change? Combines (1) recorded events inside the window, ranked by how many
 * recorded consequences they had, and (2) STATISTICAL lagged correlations between per-bucket
 * event counts and the series' per-bucket change. The two are reported separately.
 */
export function whySeries(t, name, { from, to, bucket = 30, maxLag = 3 } = {}) {
  const pts = t.series.get(name);
  if (!pts) throw new Error(`No series ${name}`);
  from ??= t.minTick;
  to ??= t.maxTick;
  const inWin = pts.filter(([k]) => k >= from && k <= to);
  const change = inWin.length ? inWin[inWin.length - 1][1] - inWin[0][1] : 0;
  const recorded = [];
  for (const e of t.events.values()) {
    if (e.t < from || e.t > to || e.r === "change") continue;
    recorded.push(e);
  }
  const typeCounts = {};
  for (const e of recorded) typeCounts[e.type] = (typeCounts[e.type] ?? 0) + 1;
  // Per-bucket deltas of the series and counts of each event type (whole trace, for power).
  const nB = Math.floor((t.maxTick - t.minTick) / bucket) + 1;
  const delta = new Array(nB).fill(0);
  for (let i = 1; i < pts.length; i++) delta[Math.floor((pts[i][0] - t.minTick) / bucket)] += pts[i][1] - pts[i - 1][1];
  const counts = {};
  for (const e of t.events.values()) {
    if (e.r === "change") continue;
    (counts[e.type] ??= new Array(nB).fill(0))[Math.floor((e.t - t.minTick) / bucket)]++;
  }
  const correlations = [];
  for (const [type, c] of Object.entries(counts)) {
    for (let lag = 0; lag <= maxLag; lag++) {
      const a = c.slice(0, nB - lag);
      const b = delta.slice(lag);
      const r = pearson(a, b);
      if (r !== null) correlations.push({ event_type: type, lag_buckets: lag, r: +r.toFixed(3) });
    }
  }
  correlations.sort((x, y) => Math.abs(y.r) - Math.abs(x.r));
  const influential = recorded
    .map((e) => ({ ...brief(e), recorded_consequences: (t.children.get(e.id) ?? []).length }))
    .sort((a, b) => b.recorded_consequences - a.recorded_consequences)
    .slice(0, 15);
  return {
    series: name,
    window: [from, to],
    change: +change.toFixed(6),
    recorded: { evidence: "recorded", events_in_window: recorded.length, by_type: typeCounts, most_consequential: influential },
    statistical: { evidence: "statistical", bucket, note: "Correlation between event counts and the series' change. It is not evidence of cause.", top: correlations.slice(0, 10) },
  };
}

/** First point where two traces of supposedly identical runs differ (divergence hunting). */
export function firstDivergence(a, b) {
  const ea = [...a.events.values()].sort((x, y) => x.id - y.id);
  const eb = [...b.events.values()].sort((x, y) => x.id - y.id);
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) {
    const x = ea[i];
    const y = eb[i];
    if (JSON.stringify(x) !== JSON.stringify(y)) {
      const at = Math.min(x?.t ?? Infinity, y?.t ?? Infinity);
      const fields = x && y ? Object.keys({ ...x, ...y }).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k])) : ["missing"];
      return { evidence: "recorded", diverged: true, index: i, tick: at, a: x ?? null, b: y ?? null, differing_fields: fields, a_ancestry: x ? why(a, x.id, { depth: 5 }).chain : [], b_ancestry: y ? why(b, y.id, { depth: 5 }).chain : [] };
    }
  }
  for (const [name, pa] of a.series) {
    const pb = b.series.get(name) ?? [];
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      if (pa[i]?.[1] !== pb[i]?.[1]) return { evidence: "recorded", diverged: true, series: name, tick: pa[i]?.[0] ?? pb[i]?.[0], a: pa[i] ?? null, b: pb[i] ?? null };
    }
  }
  return { evidence: "recorded", diverged: false };
}
