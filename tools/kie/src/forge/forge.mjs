// KIE Forge: compare alternative algorithm implementations under identical, seeded inputs.
//
// Each experiment builds its input once per size from a seed, runs every implementation on
// the same input `reps` times, checks that implementations agree (or meet the stated
// correctness rule), and reports median / p90 time, a work counter, an approximate heap
// delta and the scaling exponent between the smallest and largest size. Timings are wall
// clock on the machine that ran them and say so.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { arch, cpus, platform } from "node:os";
import { join } from "node:path";
import { prng } from "../proof/proof.mjs";

// ---------- shared ----------

class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length; k.push(key); v.push(val);
    while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v, top = v[0], lk = k.pop(), lv = v.pop();
    if (k.length) {
      let i = 0;
      for (;;) { let c = 2 * i + 1; if (c >= k.length) break; if (c + 1 < k.length && k[c + 1] < k[c]) c++; if (k[c] >= lk) break; k[i] = k[c]; v[i] = v[c]; i = c; }
      k[i] = lk; v[i] = lv;
    }
    return top;
  }
}

// ---------- pathfinding on a 4-connected grid with obstacles and terrain costs ----------

function makeGrid(n, seed) {
  const r = prng(seed), cost = new Uint8Array(n * n);
  for (let i = 0; i < n * n; i++) cost[i] = r() < 0.22 ? 0 : 1 + Math.floor(r() * 3); // 0 = wall, 1..3 = terrain cost
  cost[0] = 1; cost[n * n - 1] = 1;
  return { n, cost, start: 0, goal: n * n - 1 };
}
function neighbours(n, i, out) {
  out.length = 0;
  const x = i % n, y = (i / n) | 0;
  if (x > 0) out.push(i - 1); if (x < n - 1) out.push(i + 1); if (y > 0) out.push(i - n); if (y < n - 1) out.push(i + n);
  return out;
}
function dijkstraLike({ n, cost, start, goal }, h) {
  const dist = new Float64Array(n * n).fill(Infinity), closed = new Uint8Array(n * n), heap = new Heap(), nb = [];
  dist[start] = 0; heap.push(h(start), start);
  let expanded = 0;
  while (heap.size) {
    const u = heap.pop();
    if (closed[u]) continue; // stale heap entry
    closed[u] = 1;
    expanded++;
    if (u === goal) break;
    for (const v of neighbours(n, u, nb)) {
      if (!cost[v]) continue;
      const d = dist[u] + cost[v];
      if (d < dist[v]) { dist[v] = d; heap.push(d + h(v), v); }
    }
  }
  return { cost: dist[goal], work: expanded };
}
const PATH = {
  dijkstra: (g) => dijkstraLike(g, () => 0),
  astar_manhattan: (g) => { const gx = g.goal % g.n, gy = (g.goal / g.n) | 0; return dijkstraLike(g, (i) => Math.abs(i % g.n - gx) + Math.abs(((i / g.n) | 0) - gy)); },
  // BFS ignores terrain cost: it finds the fewest steps, so its path cost can be higher.
  bfs_steps: ({ n, cost, start, goal }) => {
    const prev = new Int32Array(n * n).fill(-1), q = new Int32Array(n * n), nb = [];
    let h = 0, t = 0, expanded = 0; q[t++] = start; prev[start] = start;
    while (h < t) { const u = q[h++]; expanded++; if (u === goal) break; for (const v of neighbours(n, u, nb)) if (cost[v] && prev[v] < 0) { prev[v] = u; q[t++] = v; } }
    if (prev[goal] < 0) return { cost: Infinity, work: expanded };
    let c = 0; for (let v = goal; v !== start; v = prev[v]) c += cost[v];
    return { cost: c, work: expanded };
  },
};

// ---------- spatial queries: points in radius ----------

function makePoints(n, seed) {
  const r = prng(seed), xs = new Float64Array(n), ys = new Float64Array(n);
  for (let i = 0; i < n; i++) { xs[i] = r() * 1000; ys[i] = r() * 1000; }
  const q = Array.from({ length: 200 }, () => [r() * 1000, r() * 1000]);
  return { n, xs, ys, q, radius: 25 };
}
const SPATIAL = {
  brute: ({ n, xs, ys, q, radius }) => {
    let found = 0, sum = 0, work = 0; const r2 = radius * radius;
    for (const [qx, qy] of q) for (let i = 0; i < n; i++) { work++; const dx = xs[i] - qx, dy = ys[i] - qy; if (dx * dx + dy * dy <= r2) { found++; sum += i; } }
    return { result: `${found}:${sum}`, work };
  },
  uniform_grid: ({ n, xs, ys, q, radius }) => {
    const cell = radius, cols = Math.ceil(1000 / cell) + 1, heads = new Int32Array(cols * cols).fill(-1), next = new Int32Array(n);
    for (let i = 0; i < n; i++) { const c = ((ys[i] / cell) | 0) * cols + ((xs[i] / cell) | 0); next[i] = heads[c]; heads[c] = i; }
    let found = 0, sum = 0, work = 0; const r2 = radius * radius;
    for (const [qx, qy] of q) {
      const cx = (qx / cell) | 0, cy = (qy / cell) | 0;
      for (let y = Math.max(0, cy - 1); y <= Math.min(cols - 1, cy + 1); y++) for (let x = Math.max(0, cx - 1); x <= Math.min(cols - 1, cx + 1); x++)
        for (let i = heads[y * cols + x]; i >= 0; i = next[i]) { work++; const dx = xs[i] - qx, dy = ys[i] - qy; if (dx * dx + dy * dy <= r2) { found++; sum += i; } }
    }
    return { result: `${found}:${sum}`, work };
  },
  sorted_sweep: ({ n, xs, ys, q, radius }) => {
    const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => xs[a] - xs[b]);
    const sx = Float64Array.from(idx, (i) => xs[i]);
    let found = 0, sum = 0, work = 0; const r2 = radius * radius;
    for (const [qx, qy] of q) {
      let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (sx[m] < qx - radius) lo = m + 1; else hi = m; }
      for (let k = lo; k < n && sx[k] <= qx + radius; k++) { work++; const i = idx[k], dx = xs[i] - qx, dy = ys[i] - qy; if (dx * dx + dy * dy <= r2) { found++; sum += i; } }
    }
    return { result: `${found}:${sum}`, work };
  },
};

// ---------- entity updates: array of objects vs structure of typed arrays ----------

function makeEntities(n, seed) {
  const r = prng(seed), init = Array.from({ length: n }, () => [r() * 100, r() * 100, r() - 0.5, r() - 0.5]);
  return { n, init };
}
const ENTITY = {
  aos_objects: ({ n, init }) => {
    const e = init.map(([x, y, vx, vy]) => ({ x, y, vx, vy }));
    for (let t = 0; t < 20; t++) for (const o of e) { o.x += o.vx * 0.016; o.y += o.vy * 0.016; if (o.x < 0 || o.x > 100) o.vx = -o.vx; if (o.y < 0 || o.y > 100) o.vy = -o.vy; }
    let s = 0; for (const o of e) s += o.x + o.y;
    return { result: s.toFixed(6), work: n * 20 };
  },
  soa_typed: ({ n, init }) => {
    const x = new Float64Array(n), y = new Float64Array(n), vx = new Float64Array(n), vy = new Float64Array(n);
    init.forEach((p, i) => { x[i] = p[0]; y[i] = p[1]; vx[i] = p[2]; vy[i] = p[3]; });
    for (let t = 0; t < 20; t++) for (let i = 0; i < n; i++) { x[i] += vx[i] * 0.016; y[i] += vy[i] * 0.016; if (x[i] < 0 || x[i] > 100) vx[i] = -vx[i]; if (y[i] < 0 || y[i] > 100) vy[i] = -vy[i]; }
    let s = 0; for (let i = 0; i < n; i++) s += x[i] + y[i];
    return { result: s.toFixed(6), work: n * 20 };
  },
};

// ---------- resource allocation: supply shared among demands with priorities ----------

function makeDemands(n, seed) {
  const r = prng(seed), d = Array.from({ length: n }, () => ({ want: 1 + r() * 9, priority: 1 + Math.floor(r() * 3) }));
  return { n, d, supply: d.reduce((s, x) => s + x.want, 0) * 0.6 };
}
function allocQuality(d, a, supply) {
  const used = a.reduce((s, x) => s + x, 0);
  const fills = d.map((x, i) => a[i] / x.want);
  return { feasible: used <= supply * (1 + 1e-9) && a.every((x, i) => x >= -1e-12 && x <= d[i].want * (1 + 1e-9)), unmet: +(d.reduce((s, x) => s + x.want, 0) - used).toFixed(6), min_fill: +Math.min(...fills).toFixed(4), high_priority_fill: +(d.reduce((s, x, i) => s + (x.priority === 3 ? a[i] : 0), 0) / d.reduce((s, x) => s + (x.priority === 3 ? x.want : 0), 0)).toFixed(4) };
}
const ALLOC = {
  greedy_priority: ({ d, supply }) => {
    const order = d.map((_, i) => i).sort((a, b) => d[b].priority - d[a].priority || d[a].want - d[b].want);
    const a = new Array(d.length).fill(0); let left = supply;
    for (const i of order) { a[i] = Math.min(d[i].want, left); left -= a[i]; }
    return { alloc: a, work: d.length };
  },
  proportional: ({ d, supply }) => {
    const tot = d.reduce((s, x) => s + x.want, 0);
    return { alloc: d.map((x) => Math.min(x.want, (supply * x.want) / tot)), work: d.length };
  },
  max_min_fair_amount: ({ d, supply }) => {
    // Water-filling on amounts (not on fill ratios): raise everyone's amount equally; capped demands release the rest.
    const order = d.map((_, i) => i).sort((a, b) => d[a].want - d[b].want);
    const a = new Array(d.length).fill(0); let left = supply;
    for (let k = 0; k < order.length; k++) { const share = left / (order.length - k), i = order[k]; a[i] = Math.min(d[i].want, share); left -= a[i]; }
    return { alloc: a, work: d.length };
  },
};

export const EXPERIMENTS = {
  pathfinding: { doc: "Shortest path on an n x n grid with walls and terrain costs 1..3. Dijkstra and A* must find the same cost; BFS minimises steps, so a higher cost from it is expected.", sizes: [64, 128, 256], make: makeGrid, impls: PATH, sig: (r) => r.cost, agree: ["dijkstra", "astar_manhattan"] },
  spatial: { doc: "200 radius queries over n random points. All methods must return the same points.", sizes: [2000, 8000, 32000], make: makePoints, impls: SPATIAL, sig: (r) => r.result },
  entity_update: { doc: "20 integration steps of n moving entities; array of objects vs structure of Float64Arrays. Same arithmetic, so results must match exactly.", sizes: [10000, 100000, 400000], make: makeEntities, impls: ENTITY, sig: (r) => r.result },
  allocation: { doc: "Share 60% of total demand among n consumers. Different policies give different allocations by design; each must be feasible. Quality: unmet demand, minimum fill, high-priority fill.", sizes: [1000, 10000, 100000], make: makeDemands, impls: ALLOC, quality: true },
};

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const p90 = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]; };

/** Run one experiment. opts: sizes, reps (5), seed (1), impls (subset), workspace (to save the report). */
export function runForge(name, opts = {}) {
  const X = EXPERIMENTS[name];
  if (!X) throw new Error(`unknown experiment "${name}": ${Object.keys(EXPERIMENTS).join(", ")}`);
  const sizes = (opts.sizes ?? X.sizes).map((s) => { if (!(Number.isInteger(s) && s > 0 && s <= 2_000_000)) throw new Error("sizes: integers 1..2,000,000"); return s; });
  const reps = Math.max(1, Math.min(opts.reps ?? 5, 50));
  const impls = opts.impls ?? Object.keys(X.impls);
  for (const i of impls) if (!X.impls[i]) throw new Error(`unknown implementation ${i}`);
  const rows = [], issues = [];
  for (const size of sizes) {
    const input = X.make(size, opts.seed ?? 1);
    const sigs = {};
    for (const impl of impls) {
      const f = X.impls[impl];
      f(input); // warm-up
      const times = [];
      let res;
      const heap0 = process.memoryUsage().heapUsed;
      for (let k = 0; k < reps; k++) { const t0 = performance.now(); res = f(input); times.push(performance.now() - t0); }
      const heapDelta = process.memoryUsage().heapUsed - heap0;
      const row = { size, impl, median_ms: +median(times).toFixed(4), p90_ms: +p90(times).toFixed(4), work: res.work, heap_delta_kb_approx: Math.round(heapDelta / 1024) };
      if (X.quality) { row.quality = allocQuality(input.d, res.alloc, input.supply); if (!row.quality.feasible) issues.push(`${impl} at size ${size}: infeasible allocation`); }
      else sigs[impl] = X.sig(res), row.result = sigs[impl];
      rows.push(row);
    }
    if (!X.quality) {
      const must = X.agree ?? impls;
      const vals = must.filter((i) => i in sigs).map((i) => String(sigs[i]));
      if (new Set(vals).size > 1) issues.push(`size ${size}: ${must.join(", ")} disagree (${vals.join(" vs ")})`);
    }
  }
  const scaling = impls.map((impl) => {
    const a = rows.find((r) => r.impl === impl && r.size === sizes[0]), b = rows.find((r) => r.impl === impl && r.size === sizes.at(-1));
    const k = sizes.length > 1 && a.median_ms > 0 && b.median_ms > 0 ? Math.log(b.median_ms / a.median_ms) / Math.log(sizes.at(-1) / sizes[0]) : null;
    return { impl, exponent: k === null ? null : +k.toFixed(2) };
  });
  const largest = rows.filter((r) => r.size === sizes.at(-1)).sort((x, y) => x.median_ms - y.median_ms);
  const summary = `${name}: fastest at n=${sizes.at(-1)} is ${largest[0].impl} (${largest[0].median_ms} ms median)` + (largest.length > 1 ? `, ${(largest.at(-1).median_ms / Math.max(largest[0].median_ms, 1e-6)).toFixed(1)}x faster than ${largest.at(-1).impl}` : "") + (issues.length ? `; ${issues.length} correctness issue(s)` : "; implementations agree");
  const report = {
    experiment: name, doc: X.doc, seed: opts.seed ?? 1, reps, sizes,
    machine: { platform: platform(), arch: arch(), cpu: cpus()[0]?.model ?? "unknown", node: process.version, note: "wall-clock timings on this machine only" },
    rows, scaling, correct: issues.length === 0, issues, summary,
  };
  if (opts.workspace) {
    const dir = join(opts.workspace, ".kie", "forge");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    report.file = join(dir, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileSync(report.file, JSON.stringify(report, null, 2));
  }
  return report;
}

export function renderForge(r) {
  const L = [r.summary, `  ${r.doc}`, `  machine: ${r.machine.cpu}, ${r.machine.platform}/${r.machine.arch}, node ${r.machine.node}`];
  for (const row of r.rows) L.push(`  n=${row.size} ${row.impl.padEnd(16)} ${String(row.median_ms).padStart(10)} ms (p90 ${row.p90_ms}) work ${row.work}${row.quality ? ` unmet ${row.quality.unmet} min_fill ${row.quality.min_fill} hi_prio ${row.quality.high_priority_fill}` : ""}`);
  L.push(`  scaling exponents: ${r.scaling.map((s) => `${s.impl} ${s.exponent}`).join(", ")}`);
  for (const i of r.issues) L.push(`  ISSUE ${i}`);
  return L.join("\n");
}
