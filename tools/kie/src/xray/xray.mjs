// Economy X-ray: reads the resource transfers a simulation recorded in its world trace and
// shows the flow network: who produces, who lives on others, which routes are full, what goes in
// circles, what runs dry first. Deterministic, read-only; every number comes from the trace.
import { flows } from "../world/trace.mjs";

/** When did each stock (a series or entity field named in `names`) first reach zero after being positive? */
export function firstToRunDry(t, { names, eps = 1e-9 } = {}) {
  const out = [];
  const scan = (where, name, pts) => {
    let positive = null;
    for (const [tick, v] of pts) {
      if (typeof v !== "number") return;
      if (v > eps) positive ??= tick;
      else if (positive !== null) { out.push({ where, name, tick, last_positive_from: positive }); return; }
    }
  };
  for (const [name, pts] of t.series) if (names.has(name)) scan("total", name, pts);
  for (const [id, e] of t.entities) for (const f of Object.keys(e.snapshots[0]?.[1] ?? {})) if (names.has(f)) scan(id, f, e.snapshots.map(([tick, x]) => [tick, x[f]]));
  return out.sort((a, b) => a.tick - b.tick || a.where.localeCompare(b.where));
}

/** If a series keeps falling as it did over its last `window` points, when is it empty? */
export function runway(t, { names, window = 60 } = {}) {
  const out = [];
  for (const [name, pts] of t.series) {
    const w = pts.slice(-window);
    if (!names.has(name) || w.length < 10) continue;
    const [t0] = w[0], [t1, v1] = w.at(-1);
    const n = w.length, mx = w.reduce((s, p) => s + p[0], 0) / n, my = w.reduce((s, p) => s + p[1], 0) / n;
    const slope = w.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / (w.reduce((s, p) => s + (p[0] - mx) ** 2, 0) || 1);
    if (slope < 0 && v1 > 0) out.push({ series: name, now: v1, per_tick: +slope.toFixed(6), ticks_left: Math.round(-v1 / slope), measured_over: [t0, t1], evidence: "extrapolation: assumes the recent trend continues" });
  }
  return out.sort((a, b) => a.ticks_left - b.ticks_left);
}

export function xray(t, { resource = null, from = -Infinity, to = Infinity, watch = [] } = {}) {
  const all = flows(t, { resource, from, to, top: Infinity }).top;
  const resources = {};
  for (const name of new Set(all.map((f) => f.resource))) {
    const routes = all.filter((f) => f.resource === name);
    const total = routes.reduce((s, f) => s + f.amount, 0);
    const nodes = new Map();
    const node = (id) => nodes.get(id) ?? nodes.set(id, { id, in: 0, out: 0 }).get(id);
    for (const r of routes) { node(r.from).out += r.amount; node(r.to).in += r.amount; }
    const list = [...nodes.values()].map((n) => {
      const net = n.in - n.out, gross = n.in + n.out;
      return { id: n.id, in: +n.in.toFixed(3), out: +n.out.toFixed(3), net: +net.toFixed(3), role: n.in === 0 ? "source" : n.out === 0 ? "sink" : Math.abs(net) < 0.1 * gross ? "hub" : net > 0 ? "importer" : "exporter" };
    }).sort((a, b) => b.in + b.out - (a.in + a.out));
    // A route is full when many of its transfers are exactly its largest one: a capacity is limiting it.
    const sizes = new Map();
    for (const e of t.events.values()) if (e.r === "transfer" && e.res === name && e.t >= from && e.t <= to) { const k = `${e.from}|${e.to}`; (sizes.get(k) ?? sizes.set(k, []).get(k)).push(e.amount); }
    const full = [];
    for (const [k, v] of sizes) {
      const max = Math.max(...v), at = v.filter((x) => x >= max * 0.999).length;
      if (v.length >= 5 && at / v.length >= 0.5) { const [a, b] = k.split("|"); full.push({ from: a, to: b, capacity: max, transfers: v.length, at_capacity: +(at / v.length).toFixed(3) }); }
    }
    full.sort((a, b) => b.at_capacity * b.transfers - a.at_capacity * a.transfers);
    const circles = [];
    for (const r of routes) { const back = routes.find((x) => x.from === r.to && x.to === r.from); if (back && r.from < r.to) { const same = Math.min(r.amount, back.amount); circles.push({ between: [r.from, r.to], there: r.amount, back: back.amount, share_wasted: +((2 * same) / (r.amount + back.amount)).toFixed(3) }); } }
    const givers = list.filter((n) => n.out > 0).sort((a, b) => b.out - a.out);
    resources[name] = {
      moved: +total.toFixed(3), routes: routes.length, nodes: list,
      biggest_giver: givers.length ? { id: givers[0].id, share: +(givers[0].out / total).toFixed(3), of: givers.length } : null,
      full_routes: full, circles: circles.sort((a, b) => Math.min(b.there, b.back) - Math.min(a.there, a.back)), top_routes: routes.slice(0, 30),
    };
  }
  // Stocks worth watching: everything that is transferred, plus names the caller gives.
  const names = new Set([...Object.keys(resources), ...watch]);
  return { schema: "kie-xray/1", evidence: "measured from recorded transfers", ticks: [t.minTick, t.maxTick], trace_complete: Boolean(t.end), dropped_records: t.end?.dropped ?? 0, resources, first_to_run_dry: firstToRunDry(t, { names }).slice(0, 30), runway: runway(t, { names }) };
}

export function renderXray(x) {
  const L = [`Ticks ${x.ticks.join("-")}${x.dropped_records ? `; WARNING: ${x.dropped_records} records were dropped, totals are too low` : ""}`];
  if (!Object.keys(x.resources).length) L.push("The trace holds no transfers (transfer() in kie_world.gd), so there is no flow network to show.");
  for (const [name, r] of Object.entries(x.resources)) {
    L.push(`${name}: ${r.moved} moved over ${r.routes} routes`);
    const by = (role) => r.nodes.filter((n) => n.role === role).slice(0, 8).map((n) => `${n.id} (${n.net > 0 ? "+" : ""}${n.net})`).join(", ");
    for (const role of ["source", "exporter", "hub", "importer", "sink"]) if (by(role)) L.push(`  ${role}s: ${by(role)}`);
    if (r.biggest_giver) L.push(`  biggest giver: ${r.biggest_giver.id}, ${Math.round(r.biggest_giver.share * 100)}% of everything moved (${r.biggest_giver.of} givers)`);
    for (const f of r.full_routes.slice(0, 5)) L.push(`  FULL ROUTE ${f.from} -> ${f.to}: ${Math.round(f.at_capacity * 100)}% of ${f.transfers} transfers at its maximum of ${f.capacity}`);
    for (const c of r.circles.slice(0, 5)) L.push(`  IN CIRCLES ${c.between.join(" <-> ")}: ${c.there} there, ${c.back} back`);
  }
  if (x.first_to_run_dry.length) L.push(`Ran dry first: ${x.first_to_run_dry.slice(0, 6).map((d) => `${d.where} ${d.name} @${d.tick}`).join(", ")}`);
  for (const r of x.runway.slice(0, 5)) L.push(`Falling: ${r.series} ${r.now}, about ${r.ticks_left} ticks left if the last ${r.measured_over[1] - r.measured_over[0]} ticks continue`);
  return L.join("\n");
}
