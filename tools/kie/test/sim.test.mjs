// Simulation Grid against the real KIE-built Godot editor binary (skipped if absent).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runScenario, saveBaseline } from "../src/sim/sim.mjs";
import { fixtureRepo, godotBinary } from "./helpers/util.mjs";

const godot = godotBinary();
const skip = godot ? false : "no KIE Godot build on this machine (set KIE_GODOT)";

test("scenario sweep: seeds x params, determinism, assertions, baseline drift", { skip, timeout: 300000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const r = await runScenario(repo, "economy-baseline", { godot, jobs: 2 });
  assert.equal(r.ok, true, JSON.stringify(r.groups.map((g) => g.errors)));
  assert.equal(r.runs, 8);
  assert.equal(r.determinism.deterministic, true);
  assert.ok(r.determinism.checkpoints >= 6);
  const [low, high] = r.groups;
  assert.ok(high.metrics.treasury.mean > low.metrics.treasury.mean, "higher tax collects more");
  assert.ok(high.metrics.unrest.mean > low.metrics.unrest.mean, "higher tax causes more unrest");
  saveBaseline(repo, r.result_file);

  // A balance change moves population beyond the 5% tolerance: flagged.
  const p = join(repo, "sim", "province.gd");
  writeFileSync(p, readFileSync(p, "utf8").replace("var growth := 0.0004", "var growth := 0.0010"));
  const r2 = await runScenario(repo, "economy-baseline", { godot, jobs: 2 });
  assert.equal(r2.ok, false);
  assert.ok(r2.regression.some((x) => x.metric === "population" && x.regressed));
});

test("determinism check catches unseeded randomness", { skip, timeout: 300000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const p = join(repo, "sim", "economy.gd");
  // Bug injected on purpose: a global, unseeded random call inside the simulation step.
  writeFileSync(p, readFileSync(p, "utf8").replace("\tvar h := harvest()", "\trandomize()\n\tvar h := harvest() * randf_range(0.99, 1.01)"));
  const sc = JSON.parse(readFileSync(join(repo, ".kie/scenarios/economy-baseline.json"), "utf8"));
  writeFileSync(join(repo, ".kie/scenarios/economy-baseline.json"), JSON.stringify({ ...sc, seeds: [1], params: {}, baseline: undefined }));
  const r = await runScenario(repo, "economy-baseline", { godot });
  assert.equal(r.determinism.deterministic, false);
  assert.ok(r.determinism.first_divergence);
  assert.equal(r.ok, false);
});

test("script errors are reported, not hidden", { skip, timeout: 300000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const p = join(repo, "sim", "economy.gd");
  writeFileSync(p, readFileSync(p, "utf8").replace("func step() -> void:", "func step() -> void:\n\tvar broken: int = null_value_that_does_not_exist"));
  const sc = JSON.parse(readFileSync(join(repo, ".kie/scenarios/economy-baseline.json"), "utf8"));
  writeFileSync(join(repo, ".kie/scenarios/economy-baseline.json"), JSON.stringify({ ...sc, seeds: [1], params: {}, timeout_s: 20, determinism: false, baseline: undefined }));
  const r = await runScenario(repo, "economy-baseline", { godot });
  assert.equal(r.ok, false);
  assert.ok(r.groups[0].failed_runs === 1);
  assert.ok(r.groups[0].errors.length > 0, "parse error surfaced");
});

test("playtesting: seeded input bot plays deterministically and finds an arena escape bug", { skip, timeout: 300000 }, async () => {
  const repo = fixtureRepo("arena2d");
  const ok = await runScenario(repo, "monkey", { godot, jobs: 2 });
  assert.equal(ok.ok, true, JSON.stringify(ok.groups[0].errors));
  assert.equal(ok.determinism.deterministic, true);
  assert.ok(ok.groups[0].metrics.coins.max >= 1, "the bot actually moves and collects");
  // Bug injected on purpose: the player is no longer kept inside the arena.
  const p = join(repo, "game.gd");
  writeFileSync(p, readFileSync(p, "utf8").replace("\t\tplayer = player.clamp(ARENA.position, ARENA.end)\n", ""));
  const bad = await runScenario(repo, "monkey", { godot, jobs: 2 });
  assert.equal(bad.ok, false);
  assert.ok(bad.assertions.some((a) => a.metric === "max_outside_px" && !a.ok));
  assert.ok(bad.groups[0].failed_asserts.some((a) => a.name === "stays_in_arena"));
});

test("playtesting: a recorded session replays to the same states", { skip, timeout: 300000 }, async () => {
  const repo = fixtureRepo("arena2d");
  const scPath = join(repo, ".kie/scenarios/monkey.json");
  const sc = JSON.parse(readFileSync(scPath, "utf8"));
  writeFileSync(join(repo, ".kie/scenarios/rec.json"), JSON.stringify({ ...sc, name: "rec", seeds: [3], determinism: false, record: true }));
  const rec = await runScenario(repo, "rec", { godot });
  const raw = JSON.parse(readFileSync(rec.result_file, "utf8")).raw_runs[0];
  const recording = JSON.parse(readFileSync(raw.recording, "utf8"));
  assert.ok(recording.events.length > 5);
  const relRec = raw.recording.slice(repo.length + 1);
  writeFileSync(join(repo, ".kie/scenarios/replay.json"), JSON.stringify({ ...sc, name: "replay", seeds: [3], determinism: false, inputs: { replay: relRec } }));
  const rep = await runScenario(repo, "replay", { godot });
  const raw2 = JSON.parse(readFileSync(rep.result_file, "utf8")).raw_runs[0];
  assert.ok(raw.states.length >= 10);
  assert.deepEqual(raw2.states, raw.states, "replay reproduces the recorded run frame by frame");
});
