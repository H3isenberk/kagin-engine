// Chronos: snapshots, restore, branch, compare, exact divergence, breakpoints, budgets.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as C from "../src/chronos/chronos.mjs";
import { fixtureRepo, godotBinary } from "./helpers/util.mjs";

const godot = godotBinary();

test("budget pruning keeps first and last snapshots", () => {
  const dir = fixtureRepo("basic2d");
  const snaps = Array.from({ length: 10 }, (_, i) => ({ tick: i * 10, bytes: 100 }));
  for (const s of snaps) writeFileSync(join(dir, `t${s.tick}.snapz`), "x");
  const r = C.enforceBudget(dir, snaps, 450);
  assert.ok(r.snaps.reduce((s, x) => s + x.bytes, 0) <= 450);
  assert.equal(r.snaps[0].tick, 0);
  assert.equal(r.snaps.at(-1).tick, 90);
  assert.ok(!existsSync(join(dir, "t80.snapz")) || r.snaps.some((s) => s.tick === 80));
});

test("invalid inputs are refused before anything runs", async () => {
  const repo = fixtureRepo("strategy_sim");
  await assert.rejects(C.record(repo, { ticks: 0 }), /ticks/);
  await assert.rejects(C.record(repo, { params: { nope: 1 } }), /unknown parameter/);
  await assert.rejects(C.record(repo, { breakpoint: 'OS.execute("rm", [])' }), /breakpoint/);
  assert.throws(() => C.loadTimeline(repo, "../../etc"), /Bad timeline id/);
  const basic = fixtureRepo("basic2d");
  await assert.rejects(C.record(basic, {}), /Digital Twin adapter|twin\.json/);
});

test("restore, branch, compare, exact divergence, inspect and breakpoints on the realm", { skip: godot ? false : "no KIE Godot build on this machine (set KIE_GODOT)", timeout: 300000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const main = await C.record(repo, { seed: 3, params: { drought_chance: 0.006 }, ticks: 480, every: 60 });
  assert.equal(main.ok, true);
  assert.equal(main.snaps.at(-1).tick, 480, "the final state is captured");
  // Restore at 240 and continue unchanged: every later state hash matches.
  const same = await C.branch(repo, main.id, { at: 240, godot });
  const c1 = C.compare(repo, main.id, same.id);
  assert.equal(c1.identical, true);
  assert.ok(c1.common_snapshots >= 5);
  // Alternative timeline with a higher tax from tick 240.
  const alt = await C.branch(repo, main.id, { at: 240, params: { tax_rate: 0.35 } });
  const c2 = C.compare(repo, main.id, alt.id);
  assert.equal(c2.first_divergent_snapshot, 240);
  assert.ok(c2.final.diffs.treasury.diff > 0, "higher tax, higher treasury");
  // Two runs that differ only in drought chance: the exact first divergent tick is found.
  const a = await C.record(repo, { seed: 5, params: { drought_chance: 0.002 }, ticks: 180, every: 90 });
  const b = await C.record(repo, { seed: 5, params: { drought_chance: 0.02 }, ticks: 180, every: 90 });
  const d = await C.firstDivergentTick(repo, a.id, b.id, { godot });
  assert.equal(d.identical, false);
  assert.equal(d.last_equal_tick + 1, d.first_divergent_tick);
  assert.ok(d.first_divergent_tick > 0 && d.first_divergent_tick <= 90);
  // Inspect between snapshots replays from the nearest one and matches a direct snapshot.
  const ins = await C.inspect(repo, main.id, 300, { godot });
  assert.equal(ins.source, "snapshot");
  const mid = await C.inspect(repo, main.id, 333, { godot });
  assert.match(mid.source, /replayed 33/);
  const fine = await C.record(repo, { seed: 3, params: { drought_chance: 0.006 }, ticks: 333, every: 333 });
  assert.equal(fine.snaps.find((s) => s.tick === 333).hash, mid.hash, "replayed state equals a straight run");
  // Historical breakpoint stops the run at the first matching tick.
  const br = await C.record(repo, { seed: 3, params: { drought_chance: 0.03 }, ticks: 3000, every: 500, breakpoint: "riots > 0" });
  assert.ok(br.break, "breakpoint hit");
  assert.equal(br.end_tick, br.break.tick);
  assert.ok(br.break.vars.riots > 0);
  assert.equal(C.listTimelines(repo).length >= 6, true);
});
