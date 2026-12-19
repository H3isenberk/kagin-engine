// GDExtension sync lab: builds the dependency-free extension, runs its project in Godot headless
// and checks that the hand-off paths agree with the C++ state and with each other.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { findCompiler, kieRoot } from "../src/zerocopy/zerocopy.mjs";
import { runGdextSync } from "../src/zerocopy/gdext.mjs";
import { resolveGodot } from "../src/sim/sim.mjs";

const godot = resolveGodot(kieRoot());
const godotRuns = spawnSync(godot, ["--version"], { stdio: "ignore", timeout: 30000 }).status === 0;
const skip = !findCompiler() ? "no C++ compiler" : !godotRuns ? `no runnable Godot binary (set KIE_GODOT; tried ${godot})` : false;

test("GDExtension sync lab: bulk paths read back exactly, call counts as designed, deterministic", { skip, timeout: 60000 }, () => {
  const entities = [500, 2000];
  const a = runGdextSync({ entities, frames: 8, seed: 7, godot });
  assert.equal(a.ok, true, JSON.stringify(a).slice(0, 2000));
  assert.equal(a.godot_exit, 0);
  assert.equal(a.results.length, entities.length);
  for (const [i, r] of a.results.entries()) {
    const n = entities[i];
    const p = r.paths;
    assert.equal(r.entities, n);
    assert.equal(p.per_instance.calls_per_frame, n);
    assert.equal(p.bulk_new_array.calls_per_frame, 1);
    assert.equal(p.bulk_persistent_dirty.calls_per_frame, 1);
    // Both bulk paths were read back from Godot every frame and matched the C++ state bit for bit.
    assert.equal(p.bulk_new_array.frames_readback_mismatch, 0);
    assert.equal(p.bulk_persistent_dirty.frames_readback_mismatch, 0);
    assert.equal(p.per_instance.args_match_buffer_layout_cxx_only, true);
    // The persistent array was never reallocated or copied on write.
    assert.equal(p.bulk_persistent_dirty.buffer_pointer_changes, 0);
    assert.equal(p.bulk_persistent_dirty.allocations_by_extension_per_frame, 0);
    assert.equal(p.bulk_new_array.godot_copy_bytes_per_frame_dummy, n * 48);
    assert.ok(r.dirty_avg > 0 && r.dirty_avg < n);
    assert.ok(p.bulk_persistent_dirty.cxx_bytes_written_per_frame < p.bulk_new_array.cxx_bytes_written_per_frame);
    for (const k of Object.keys(p)) assert.ok(p[k].us_median >= 0);
  }
  // Same seed, same state; another seed, another state.
  const b = runGdextSync({ entities, frames: 8, seed: 7, godot });
  assert.deepEqual(b.results.map((r) => r.checksum_final), a.results.map((r) => r.checksum_final));
  const c = runGdextSync({ entities: [500], frames: 8, seed: 8, godot });
  assert.notEqual(c.results[0].checksum_final, a.results[0].checksum_final);
});

test("GDExtension sync lab: bad arguments are rejected before anything runs", () => {
  assert.throws(() => runGdextSync({ entities: [0] }), /entities/);
  assert.throws(() => runGdextSync({ entities: [1000], frames: 0 }), /frames/);
  assert.throws(() => runGdextSync({ entities: [1000], awakePct: 101 }), /awake/);
});
