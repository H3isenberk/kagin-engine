// Economic-crisis demonstration: Chronos, the world trace and the Causality Engine as one workflow.
import test from "node:test";
import assert from "node:assert/strict";
import { fixtureRepo, godotBinary } from "./helpers/util.mjs";
import { investigate, renderInvestigation } from "../src/chronos/investigate.mjs";

const godot = godotBinary();
const skip = godot ? false : "no KIE Godot build on this machine (set KIE_GODOT)";

test("inputs are validated before anything runs", async () => {
  const repo = fixtureRepo("strategy_sim");
  await assert.rejects(investigate(repo, { change: { tax_rate: 0.1 } }), /condition/);
  await assert.rejects(investigate(repo, { condition: "crises > 0" }), /change/);
  await assert.rejects(investigate(repo, { condition: 'OS.execute("x")', change: { tax_rate: 0.1 } }), /breakpoint/);
  await assert.rejects(investigate(repo, { condition: "crises > 0", change: { nope: 1 } }), /unknown parameter/);
});

test("crisis: failure tick, recorded chain, valid replay, counterfactual, point of no return, other seeds", { skip, timeout: 300000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const args = { seed: 3, params: { drought_chance: 0.02 }, ticks: 3000, condition: "crises > 0", change: { drought_chance: 0 }, verify_seeds: [11, 12] };
  const r = await investigate(repo, args);
  assert.equal(r.found, true);
  assert.ok(r.failure.vars.crises > 0);
  // Recorded: a parent chain that ends in the crisis and starts at a drought, all at or before the failure tick.
  assert.equal(r.recorded.evidence, "recorded");
  assert.equal(r.recorded.chain.at(-1).type, "crisis");
  assert.ok(r.recorded.root_causes.some((x) => x.type === "drought"));
  for (const c of r.recorded.chain) assert.ok(c.t <= r.failure.tick);
  // The state was restored before the earliest recorded root cause and the unchanged replay reproduces the failure exactly.
  assert.ok(r.counterfactual.restored_at_tick < Math.min(...r.recorded.root_causes.map((x) => x.t)));
  assert.equal(r.counterfactual.replay_valid, true);
  assert.equal(r.counterfactual.control_failed_at, r.failure.tick);
  // Restored before every recorded root cause, removing droughts avoids the crisis (the fixture
  // now records an unrecovered earlier drought as a cause too; before, this replay still failed).
  assert.equal(r.counterfactual.outcome, "avoided");
  // Bisection brackets the point of no return: effective at one snapshot, too late at the next tried.
  const p = r.point_of_no_return;
  assert.ok(p.still_effective_at >= r.counterfactual.restored_at_tick && p.too_late_at > p.still_effective_at && p.too_late_at < r.failure.tick);
  assert.ok(p.tried.find((x) => x.tick === p.still_effective_at).changes_outcome);
  assert.ok(!p.tried.find((x) => x.tick === p.too_late_at).changes_outcome);
  // Every recorded root cause lies before the point of no return's upper bound: the trace no longer blames a cause that came too late.
  assert.ok(Math.min(...r.recorded.root_causes.map((x) => x.t)) < p.too_late_at);
  // Without droughts no other seed reaches a crisis in the same span; with them, they do.
  assert.equal(r.across_seeds.changed_failures, 0);
  assert.ok(r.across_seeds.baseline_failures >= 1);
  // The four kinds of statement are labelled.
  assert.match(r.counterfactual.evidence, /one replayed world/);
  assert.ok(r.hypotheses.length >= 1 && r.hypotheses.every((h) => h.evidence === "unverified"));
  if (r.correlations) assert.equal(r.correlations.evidence, "statistical");
  assert.match(renderInvestigation(r), /RECORDED chain: /);
  // Deterministic: the same investigation gives the same ticks.
  const again = await investigate(repo, { ...args, verify_seeds: [] });
  assert.equal(again.failure.tick, r.failure.tick);
  assert.deepEqual(again.point_of_no_return && [again.point_of_no_return.still_effective_at, again.point_of_no_return.too_late_at], p && [p.still_effective_at, p.too_late_at]);
});

test("a condition that never holds is reported as not found", { skip, timeout: 120000 }, async () => {
  const r = await investigate(fixtureRepo("strategy_sim"), { seed: 3, params: { drought_chance: 0 }, ticks: 200, condition: "crises > 0", change: { tax_rate: 0.1 } });
  assert.equal(r.found, false);
});
