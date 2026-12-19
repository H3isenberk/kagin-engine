// KIE World Observatory: queries over a simulation's world trace (JSON lines written by
// kie_world.gd). Deterministic local code; no model calls. Every answer carries an evidence
// label: "recorded" (written by the simulation), "measured" (computed from recorded values) or
// "statistical" (a pattern, not a cause).
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";

/** Load a trace. Small traces load synchronously; large ones should use loadTraceStream. */
export function loadTrace(file) {
  const t = emptyTrace(file);
  for (const line of readFileSync(file, "utf8").split("\n")) addLine(t, line);
  return finish(t);
}

export async function loadTraceStream(file) {
  const t = emptyTrace(file);
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) addLine(t, line);
  return finish(t);
}

function emptyTrace(file) {
  return { file, bytes: statSync(file).size, events: new Map(), children: new Map(), series: new Map(), entities: new Map(), end: null, minTick: Infinity, maxTick: -Infinity, records: 0, bad_lines: 0 };
}

function addLine(t, line) {
  if (!line) return;
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    t.bad_lines++;
    return;
  }
  t.records++;
  if (typeof r.t === "number") {
    t.minTick = Math.min(t.minTick, r.t);
    t.maxTick = Math.max(t.maxTick, r.t);
  }
  switch (r.r) {
    case "event":
    case "transfer":
    case "decision":
    case "change":
      t.events.set(r.id, r);
      for (const p of r.parents ?? []) {
        if (!t.children.has(p)) t.children.set(p, []);
        t.children.get(p).push(r.id);
      }
      break;
    case "series": {
      if (!t.series.has(r.name)) t.series.set(r.name, []);
      t.series.get(r.name).push([r.t, r.v]);
      break;
    }
    case "entity": {
      if (!t.entities.has(r.id)) t.entities.set(r.id, { kind: r.kind, snapshots: [] });
      t.entities.get(r.id).snapshots.push([r.t, r.f]);
      break;
    }
    case "end":
      t.end = r;
      break;
  }
}

function finish(t) {
  if (t.minTick === Infinity) t.minTick = t.maxTick = 0;
  return t;
}

const entityOf = (e) => e.entity ?? e.data?.entity ?? e.to ?? null;

export function summary(t) {
  const byType = {};
  const bySystem = {};
  for (const e of t.events.values()) {
    byType[e.type] = (byType[e.type] ?? 0) + 1;
    bySystem[e.sys] = (bySystem[e.sys] ?? 0) + 1;
  }
  return {
    evidence: "recorded",
    file: t.file,
    bytes: t.bytes,
    ticks: [t.minTick, t.maxTick],
    records: t.records,
    dropped: t.end?.dropped ?? 0,
    complete: Boolean(t.end),
    events: t.events.size,
    by_type: byType,
    by_system: bySystem,
    series: [...t.series.keys()],
    entities: t.entities.size,
    entity_sample_every: t.end?.sample ?? null,
  };
}

export function events(t, { type = null, sys = null, entity = null, from = -Infinity, to = Infinity, limit = 50, where = null } = {}) {
  const out = [];
  let total = 0;
  for (const e of t.events.values()) {
    if (type && e.type !== type) continue;
    if (sys && e.sys !== sys) continue;
    if (entity && entityOf(e) !== entity && e.from !== entity) continue;
    if (e.t < from || e.t > to) continue;
    if (where && !where(e)) continue;
    total++;
    if (out.length < limit) out.push(e);
  }
  return { evidence: "recorded", total, shown: out.length, events: out };
}

/** Time series with optional bucketing. agg: mean | sum | min | max | last. */
export function series(t, name, { from = -Infinity, to = Infinity, bucket = 1, agg = "mean" } = {}) {
  const raw = (t.series.get(name) ?? []).filter(([tick]) => tick >= from && tick <= to);
  if (!t.series.has(name)) throw new Error(`No series ${name}. Available: ${[...t.series.keys()].join(", ")}`);
  if (bucket <= 1) return { evidence: "recorded", name, points: raw };
  const buckets = new Map();
  for (const [tick, v] of raw) {
    const b = Math.floor(tick / bucket) * bucket;
    if (!buckets.has(b)) buckets.set(b, []);
    buckets.get(b).push(v);
  }
  const f = {
    mean: (a) => a.reduce((s, x) => s + x, 0) / a.length,
    sum: (a) => a.reduce((s, x) => s + x, 0),
    min: (a) => Math.min(...a),
    max: (a) => Math.max(...a),
    last: (a) => a[a.length - 1],
  }[agg];
  return { evidence: "measured", name, bucket, agg, points: [...buckets].map(([b, a]) => [b, +f(a).toFixed(6)]) };
}

/**
 * An entity's state at a tick: the nearest snapshot at or before it, plus recorded field
 * changes after that snapshot up to the tick. Says how old the snapshot is.
 */
export function entityAt(t, id, tick = Infinity) {
  const ent = t.entities.get(id);
  let base = null;
  for (const s of ent?.snapshots ?? []) if (s[0] <= tick) base = s;
  const fields = { ...(base?.[1] ?? {}) };
  const applied = [];
  for (const e of t.events.values()) {
    if (e.r !== "change" || e.entity !== id) continue;
    if (e.t > tick || (base && e.t < base[0])) continue;
    fields[e.field] = e.new;
    applied.push(e.id);
  }
  return { evidence: "recorded", id, kind: ent?.kind ?? null, at: tick === Infinity ? t.maxTick : tick, snapshot_tick: base?.[0] ?? null, changes_applied: applied.length, fields };
}

export function entityHistory(t, id, field) {
  const snaps = (t.entities.get(id)?.snapshots ?? []).map(([tick, f]) => [tick, f[field]]).filter(([, v]) => v !== undefined);
  const changes = [...t.events.values()].filter((e) => e.r === "change" && e.entity === id && e.field === field).map((e) => [e.t, e.new]);
  return { evidence: "recorded", id, field, points: [...snaps, ...changes].sort((a, b) => a[0] - b[0]) };
}

/** Resource flows aggregated by source and destination. */
export function flows(t, { resource = null, from = -Infinity, to = Infinity, top = 20 } = {}) {
  const agg = new Map();
  for (const e of t.events.values()) {
    if (e.r !== "transfer" || (resource && e.res !== resource) || e.t < from || e.t > to) continue;
    const k = `${e.res}|${e.from}|${e.to}`;
    const a = agg.get(k) ?? { resource: e.res, from: e.from, to: e.to, amount: 0, transfers: 0, systems: new Set() };
    a.amount += e.amount;
    a.transfers++;
    a.systems.add(e.sys);
    agg.set(k, a);
  }
  const all = [...agg.values()].map((a) => ({ ...a, amount: +a.amount.toFixed(3), systems: [...a.systems] })).sort((a, b) => b.amount - a.amount);
  return { evidence: "measured", total_amount: +all.reduce((s, a) => s + a.amount, 0).toFixed(3), routes: all.length, top: all.slice(0, top) };
}

/**
 * Statistical anomalies in a series: points whose rolling z-score exceeds z, and level
 * shifts (the largest change between consecutive windows). Patterns, not causes.
 */
export function anomalies(t, name, { window = 30, z = 3 } = {}) {
  const pts = t.series.get(name) ?? [];
  const spikes = [];
  for (let i = window; i < pts.length; i++) {
    const w = pts.slice(i - window, i).map((p) => p[1]);
    const m = w.reduce((s, x) => s + x, 0) / w.length;
    const sd = Math.sqrt(w.reduce((s, x) => s + (x - m) ** 2, 0) / w.length);
    // A flat window has no spread: any move off it counts as an anomaly of infinite z.
    const score = sd > 1e-12 ? (pts[i][1] - m) / sd : pts[i][1] === m ? 0 : Infinity;
    if (Math.abs(score) >= z) spikes.push({ tick: pts[i][0], value: pts[i][1], window_mean: +m.toFixed(6), z: Number.isFinite(score) ? +score.toFixed(2) : "flat-window" });
  }
  let shift = null;
  for (let i = window; i + window <= pts.length; i += window) {
    const a = pts.slice(i - window, i).map((p) => p[1]);
    const b = pts.slice(i, i + window).map((p) => p[1]);
    const ma = a.reduce((s, x) => s + x, 0) / a.length;
    const mb = b.reduce((s, x) => s + x, 0) / b.length;
    const rel = ma === 0 ? 0 : (mb - ma) / Math.abs(ma);
    if (!shift || Math.abs(rel) > Math.abs(shift.relative_change)) shift = { from_tick: pts[i - window][0], at_tick: pts[i][0], before_mean: +ma.toFixed(6), after_mean: +mb.toFixed(6), relative_change: +rel.toFixed(4) };
  }
  return { evidence: "statistical", series: name, window, z, spikes: spikes.slice(0, 50), spike_count: spikes.length, largest_level_shift: shift };
}

/** Entities that are outliers on a field at a snapshot tick (z-score across entities). */
export function entityOutliers(t, field, { tick = null, z = 2 } = {}) {
  const at = tick ?? Math.max(...[...t.entities.values()].flatMap((e) => e.snapshots.map((s) => s[0])));
  const vals = [];
  for (const [id, e] of t.entities) {
    const s = e.snapshots.find((x) => x[0] === at);
    if (s && typeof s[1][field] === "number") vals.push([id, s[1][field]]);
  }
  const m = vals.reduce((s, [, v]) => s + v, 0) / Math.max(1, vals.length);
  const sd = Math.sqrt(vals.reduce((s, [, v]) => s + (v - m) ** 2, 0) / Math.max(1, vals.length));
  const out = vals.map(([id, v]) => ({ id, value: v, z: sd ? +((v - m) / sd).toFixed(2) : 0 })).filter((x) => Math.abs(x.z) >= z).sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  return { evidence: "statistical", field, tick: at, mean: +m.toFixed(6), stddev: +sd.toFixed(6), outliers: out };
}
