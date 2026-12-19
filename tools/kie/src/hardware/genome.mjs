// KIE Hardware Genome: a reusable profile of the machine KIE runs on, measured, not inferred.
// Micro-benchmarks: single-thread integer and float throughput, worker-thread scaling,
// memory copy bandwidth, allocation rate, Genesis and Adaptive Kernel simulation throughput.
// It never changes power settings, clocks or OS configuration. A profile only describes the
// machine that produced it: a Linux cloud profile says nothing about a MacBook.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, availableParallelism, cpus, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const WORK = `
  const { parentPort, workerData } = require("node:worker_threads");
  let x = 0;
  for (let i = 0; i < workerData; i++) x = (x + Math.imul(i, 2654435761)) | 0;
  parentPort.postMessage(x);
`;

function spin(n) { let x = 0; for (let i = 0; i < n; i++) x = (x + Math.imul(i, 2654435761)) | 0; return x; }

async function threadScaling(maxThreads, perThread = 2e8) {
  const out = [];
  for (let t = 1; t <= maxThreads; t *= 2) {
    const t0 = performance.now();
    await Promise.all(Array.from({ length: t }, () => new Promise((res, rej) => {
      const w = new Worker(WORK, { eval: true, workerData: perThread });
      w.once("message", () => { w.terminate(); res(); });
      w.once("error", rej);
    })));
    const s = (performance.now() - t0) / 1000;
    out.push({ threads: t, seconds: +s.toFixed(3), mops_total: +((t * perThread) / s / 1e6).toFixed(0) });
  }
  const base = out[0].mops_total;
  for (const r of out) r.speedup = +(r.mops_total / base).toFixed(2);
  return out;
}

/** Measure this machine. quick=true uses smaller workloads (for tests). */
export async function measure({ quick = false } = {}) {
  const t0 = performance.now();
  const n = quick ? 2e7 : 2e8;
  let s = performance.now(); spin(n); const intMops = n / ((performance.now() - s) / 1000) / 1e6;
  const fa = new Float64Array(1 << 20).map((_, i) => i * 0.5);
  s = performance.now(); let acc = 0; for (let r = 0; r < (quick ? 20 : 200); r++) for (let i = 0; i < fa.length; i++) acc += fa[i] * 1.0000001; const flopsM = ((quick ? 20 : 200) * fa.length * 2) / ((performance.now() - s) / 1000) / 1e6;
  const mb = quick ? 16 : 128, src = new Uint8Array(mb << 20).fill(1), dst = new Uint8Array(mb << 20);
  s = performance.now(); for (let r = 0; r < 5; r++) dst.set(src); const copyGBs = (5 * mb) / 1024 / ((performance.now() - s) / 1000);
  s = performance.now(); let keep = 0; for (let i = 0; i < (quick ? 2e5 : 2e6); i++) { const o = { a: i, b: [i] }; keep += o.b.length; } const allocsM = (quick ? 2e5 : 2e6) / ((performance.now() - s) / 1000) / 1e6;
  const threads = await threadScaling(Math.min(availableParallelism(), quick ? 2 : 16), quick ? 2e7 : 2e8);
  const { compileModel, run } = await import("../genesis/genesis.mjs");
  const model = JSON.parse(readFileSync(new URL("../../../../tests/fixtures/strategy_sim/.kie/genesis/food-economy.json", import.meta.url), "utf8"));
  const c = compileModel(model);
  s = performance.now(); const ticks = quick ? 2000 : 20000; run(c, { ticks, sample: ticks }); const genesisUs = ((performance.now() - s) * 1000) / ticks;
  const K = await import("../adaptive/kernel.mjs");
  const ent = K.simulate({ districts: quick ? 8 : 64, seed: 1 }, quick ? 50 : 200, "entity");
  return {
    schema: "kie-hardware/1",
    measured_at: new Date().toISOString(),
    machine: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model ?? "unknown", logical_cpus: availableParallelism(), memory_gb: +(totalmem() / 2 ** 30).toFixed(1), node: process.version },
    quick,
    cpu: { int_mops_single_thread: +intMops.toFixed(0), float_mflops_single_thread: +flopsM.toFixed(0), thread_scaling: threads },
    memory: { copy_gb_per_s: +copyGBs.toFixed(2), small_allocs_millions_per_s_approx: +allocsM.toFixed(2), alloc_note: "upper bound: the JIT may remove short-lived allocations" },
    simulation: { genesis_food_economy_us_per_tick: +genesisUs.toFixed(2), adaptive_entity_level: { people: ent.totals.population, ms_per_tick: +ent.ms_per_tick.toFixed(3) } },
    not_measured: ["GPU and frame times (need the editor with a display)", "build performance (run tools/build-editor.sh and record its time)"],
    seconds: +((performance.now() - t0) / 1000).toFixed(1),
    _sink: keep + acc > 0 ? undefined : 0,
  };
}

export function profileName(p) {
  return `${p.machine.platform}-${p.machine.arch}-${createHash("sha256").update(p.machine.cpu + p.machine.memory_gb).digest("hex").slice(0, 8)}`;
}

export function saveProfile(workspace, p) {
  const dir = join(workspace, ".kie", "hardware");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${profileName(p)}.json`);
  writeFileSync(file, JSON.stringify(p, null, 2));
  return file;
}

/**
 * Check project budgets (.kie/budgets.json) against a measured profile:
 * { "sim_tick_us": 50, "entities_per_tick": 20000, "memory_mb": 4096 }. Only budgets this
 * profile can speak to are judged; the rest are reported as not measurable here.
 */
export function checkBudgets(p, budgets) {
  const out = [];
  const add = (name, ok, detail) => out.push({ budget: name, ok, detail });
  if (budgets.sim_tick_us !== undefined) add("sim_tick_us", p.simulation.genesis_food_economy_us_per_tick <= budgets.sim_tick_us, `reference Genesis tick ${p.simulation.genesis_food_economy_us_per_tick} us vs budget ${budgets.sim_tick_us} us`);
  if (budgets.entities_per_tick !== undefined) {
    const a = p.simulation.adaptive_entity_level, perMs = a.people / Math.max(a.ms_per_tick, 1e-6);
    const frameMs = budgets.sim_ms_per_frame ?? 4;
    add("entities_per_tick", perMs * frameMs >= budgets.entities_per_tick, `about ${Math.round(perMs * frameMs)} entity-level people per ${frameMs} ms of one thread vs target ${budgets.entities_per_tick}`);
  }
  if (budgets.memory_mb !== undefined) add("memory_mb", p.machine.memory_gb * 1024 >= budgets.memory_mb * 2, `${p.machine.memory_gb} GB RAM; budget ${budgets.memory_mb} MB (needs 2x headroom for editor + tools)`);
  for (const k of Object.keys(budgets)) if (!["sim_tick_us", "entities_per_tick", "memory_mb", "sim_ms_per_frame"].includes(k)) add(k, null, "not measurable from this profile (needs the editor on the target machine)");
  return { machine: p.machine, results: out, note: `judged against measurements from ${p.machine.cpu} (${p.machine.platform}); other machines need their own profile` };
}

export function loadBudgets(workspace) {
  const f = join(workspace, ".kie", "budgets.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
}
