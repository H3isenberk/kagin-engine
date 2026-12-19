// Synthetic Players on the realm: deterministic policies, outcomes, anomalies, conservation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runPlayers } from "../src/players/players.mjs";
import { fixtureRepo, godotBinary } from "./helpers/util.mjs";

const godot = godotBinary();

test("player policies run, conserve resources and expose the alternating-tax exploit", { skip: godot ? false : "no KIE Godot build", timeout: 300000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const r = await runPlayers(repo, { seeds: [1, 2], ticks: 720, params: { drought_chance: 0.006 }, godot });
  assert.equal(r.policies.length, 7);
  for (const p of r.policies) {
    assert.equal(p.failed_runs, 0, p.policy);
    assert.deepEqual(p.failed_checks, [], `${p.policy} breaks a check (conservation included)`);
  }
  const by = Object.fromEntries(r.policies.map((p) => [p.policy, p.outcomes]));
  assert.ok(by.aggressive.riots.mean > by.conservative.riots.mean, "high taxes cause riots");
  assert.ok(r.anomalies.some((a) => a.kind === "exploit" && a.policy === "exploit"));
  // Same seeds, same outcomes.
  const again = await runPlayers(repo, { seeds: [1, 2], ticks: 720, params: { drought_chance: 0.006 }, policies: ["random", "exploit"], godot });
  assert.equal(again.policies.find((p) => p.policy === "random").outcomes.treasury.mean, by.random.treasury.mean);
  await assert.rejects(runPlayers(repo, { policies: ["cheater"], godot }), /must be one of/);
});
