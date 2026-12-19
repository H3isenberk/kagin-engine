// Compute: run many independent `kie` jobs on worker processes of THIS machine.
// A bounded queue: fixed worker count, per-job timeout, limited retries, results in job order.
// Only analysis commands are allowed; agent-driving and server commands are refused.
// Scope, stated plainly: this is a local process pool. Sending jobs to other machines is not built.
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../bin/kie.mjs", import.meta.url));
export const ALLOWED = new Set(["version", "index", "context", "map", "search", "health", "rules", "impact", "spectre", "assets", "singularity", "sim", "proof", "nemesis", "players", "multiverse", "genesis", "chronos", "forge", "adaptive", "hardware", "lab", "world", "why", "debug"]);

export function defaultWorkers() {
  // Half the hardware threads: the editor and the agent server stay responsive on a laptop.
  return Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2)));
}

function runOne(job, { timeoutMs, cwd }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [CLI, ...job.args], { cwd, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let out = "";
    let err = "";
    let timedOut = false;
    const cap = (s, chunk) => (s.length < 262144 ? s + chunk : s);
    child.stdout.on("data", (d) => (out = cap(out, d)));
    child.stderr.on("data", (d) => (err = cap(err, d)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ status: "failed", exit: null, ms: Date.now() - started, stdout: out, stderr: String(e.message) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: timedOut ? "timeout" : code === 0 ? "ok" : "failed", exit: code, ms: Date.now() - started, stdout: out, stderr: err });
    });
  });
}

/**
 * @param {{id?: string, args: string[], timeout_ms?: number}[]} jobs
 * @param {{workers?: number, timeoutMs?: number, retries?: number, cwd?: string, tail?: number}} opts
 */
export async function compute(jobs, { workers = defaultWorkers(), timeoutMs = 120000, retries = 0, cwd = process.cwd(), tail = 2000 } = {}) {
  if (!Array.isArray(jobs) || !jobs.length) throw new Error("No jobs.");
  if (jobs.length > 2000) throw new Error("At most 2000 jobs per run.");
  workers = Math.max(1, Math.min(32, Math.floor(workers), jobs.length));
  retries = Math.max(0, Math.min(3, Math.floor(retries)));
  const results = new Array(jobs.length);
  jobs.forEach((j, i) => {
    if (!Array.isArray(j.args) || !j.args.length || !j.args.every((a) => typeof a === "string")) throw new Error(`Job ${i}: args must be a list of strings.`);
    if (!ALLOWED.has(j.args[0])) throw new Error(`Job ${i}: 'kie ${j.args[0]}' is not allowed here (analysis commands only).`);
  });
  const started = Date.now();
  let next = 0;
  let peak = 0;
  let running = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= jobs.length) return;
      const job = jobs[i];
      running++;
      peak = Math.max(peak, running);
      let r;
      let attempts = 0;
      do {
        attempts++;
        r = await runOne(job, { timeoutMs: job.timeout_ms ?? timeoutMs, cwd });
      } while (r.status !== "ok" && attempts <= retries);
      running--;
      results[i] = { id: job.id ?? String(i), args: job.args, status: r.status, exit: r.exit, attempts, ms: r.ms, stdout: r.stdout.slice(-tail), stderr: r.stderr.slice(-Math.min(tail, 600)) };
    }
  }
  await Promise.all(Array.from({ length: workers }, worker));
  const wall = Date.now() - started;
  const cpu = results.reduce((s, r) => s + r.ms, 0);
  return {
    schema: "kie-compute/1",
    scope: "local worker processes on this machine; no remote workers",
    workers,
    peak_running: peak,
    jobs: results.length,
    ok: results.filter((r) => r.status === "ok").length,
    failed: results.filter((r) => r.status === "failed").length,
    timeout: results.filter((r) => r.status === "timeout").length,
    wall_ms: wall,
    job_ms_total: cpu,
    speedup_vs_serial: wall > 0 ? Number((cpu / wall).toFixed(2)) : null,
    results,
  };
}

export function renderCompute(r) {
  const lines = [`Compute: ${r.jobs} job(s) on ${r.workers} worker(s): ${r.ok} ok, ${r.failed} failed, ${r.timeout} timed out. Wall ${r.wall_ms} ms, job time ${r.job_ms_total} ms (x${r.speedup_vs_serial} vs one after another). ${r.scope}.`];
  for (const x of r.results) {
    const first = (x.status === "ok" ? x.stdout : x.stderr || x.stdout).trim().split("\n")[0] ?? "";
    lines.push(`- [${x.status}] ${x.id} (${x.ms} ms${x.attempts > 1 ? `, ${x.attempts} attempts` : ""}): ${first.slice(0, 160)}`);
  }
  return lines.join("\n");
}
