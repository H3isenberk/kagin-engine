// Compute: local worker pool for kie jobs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compute, renderCompute } from "../src/compute/compute.mjs";

test("compute: results keep job order, workers run in parallel, failures are reported per job", async () => {
  const jobs = [{ id: "a", args: ["version"] }, { id: "b", args: ["assets", "nonsense"] }, { id: "c", args: ["version"] }, { id: "d", args: ["version"] }];
  const r = await compute(jobs, { workers: 3 });
  assert.deepEqual(r.results.map((x) => x.id), ["a", "b", "c", "d"]);
  assert.deepEqual(r.results.map((x) => x.status), ["ok", "failed", "ok", "ok"]);
  assert.equal(r.workers, 3);
  assert.ok(r.peak_running >= 2, "more than one job ran at the same time");
  assert.match(r.results[0].stdout, /\d+\.\d+\.\d+/);
  assert.match(r.results[1].stderr, /Usage/);
  assert.match(renderCompute(r), /3 ok, 1 failed, 0 timed out/);
  assert.match(r.scope, /no remote workers/);
});

test("compute: timeout kills the job and retries are bounded", async () => {
  const r = await compute([{ id: "slow", args: ["version"] }], { timeoutMs: 1, retries: 2 });
  assert.equal(r.results[0].status, "timeout");
  assert.equal(r.results[0].attempts, 3);
});

test("compute: commands that drive agents or servers are refused before anything runs", async () => {
  await assert.rejects(() => compute([{ args: ["version"] }, { args: ["mcp"] }]), /not allowed/);
  await assert.rejects(() => compute([{ args: ["task", "run", "x"] }]), /not allowed/);
  await assert.rejects(() => compute([]), /No jobs/);
});
