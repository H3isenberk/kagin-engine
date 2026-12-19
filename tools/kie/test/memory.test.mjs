// Memory architecture: layers, provenance, access control, temporal view, task memory in context packs.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compileContext } from "../src/context/compiler.mjs";
import { addKnowledge, editKnowledge, getKnowledge, layerOf, memoryAsOf, memoryForTask, recordEpisode, searchKnowledge } from "../src/knowledge/knowledge.mjs";
import { fixtureRepo, git } from "./helpers/util.mjs";

test("entries get a layer and provenance; agent decisions stay proposed", () => {
  const repo = fixtureRepo("strategy_sim");
  assert.equal(layerOf("failed-approach"), "failure");
  assert.equal(layerOf("procedure"), "procedural");
  const p = addKnowledge(repo, { kind: "decision", title: "Economy ticks at 10 Hz", body: "Economy runs every 6 physics frames.", files: ["sim/economy.gd"] });
  assert.equal(p.status, "active");
  assert.equal(p.provenance.author, "person");
  const a = addKnowledge(repo, { kind: "decision", title: "Use fixed point food", body: "Agent suggests fixed point food values.", author: "agent", evidence: ["sim/economy.gd"] });
  assert.equal(a.status, "proposed");
  const hit = searchKnowledge(repo, "fixed point food").find((h) => h.id === a.id);
  assert.match(hit.status, /proposed by an agent/);
  assert.equal(hit.author, "agent");
  // Agent notes on non-decision kinds are active.
  assert.equal(addKnowledge(repo, { kind: "failed-approach", title: "Threaded economy", body: "Deadlocked.", author: "agent" }).status, "active");
  assert.ok(searchKnowledge(repo, "threaded economy", { layer: "failure" }).length === 1);
  assert.equal(searchKnowledge(repo, "threaded economy", { layer: "performance" }).length, 0);
});

test("locked entries can only be changed by a person", () => {
  const repo = fixtureRepo("strategy_sim");
  const e = addKnowledge(repo, { kind: "rule", title: "No floats in saves", body: "Saves store integers.", locked: true });
  assert.equal(e.locked, true);
  assert.throws(() => editKnowledge(repo, e.id, { body: "x" }, { author: "agent" }), /locked/);
  assert.throws(() => addKnowledge(repo, { kind: "rule", title: "Floats ok", body: "y", supersedes: e.id, author: "agent" }), /locked/);
  // An agent can't lock its own entry or change status.
  const n = addKnowledge(repo, { kind: "note", title: "n", body: "b", author: "agent", locked: true });
  assert.equal(n.locked, false);
  assert.throws(() => editKnowledge(repo, n.id, { status: "active" }, { author: "agent" }), /person/);
  // Linked files must be inside the project.
  assert.throws(() => addKnowledge(repo, { kind: "note", title: "t", body: "b", files: ["../etc/passwd"] }), /project-relative/);
});

test("temporal view returns what memory said at a past time", async () => {
  const repo = fixtureRepo("strategy_sim");
  const e = addKnowledge(repo, { kind: "mechanic", title: "Province ids", body: "Ids start at 0." });
  await new Promise((r) => setTimeout(r, 15));
  const mid = new Date().toISOString();
  await new Promise((r) => setTimeout(r, 15));
  editKnowledge(repo, e.id, { body: "Ids start at 1." });
  assert.equal(getKnowledge(repo, e.id).body, "Ids start at 1.");
  const then = memoryAsOf(repo, mid).find((x) => x.id === e.id);
  assert.equal(then.body, "Ids start at 0.");
  assert.equal(then.edits_after, 1);
  assert.equal(memoryAsOf(repo, "2000-01-01T00:00:00Z").length, 0);
});

test("failure memory on the same files reaches the context pack; stale memory is only a warning", () => {
  const repo = fixtureRepo("strategy_sim");
  const f = recordEpisode(repo, { kind: "failed-approach", title: "Task failed: cache province totals", body: "Caching totals desynced after migration.", files: ["sim/economy.gd", "missing/file.gd"] });
  assert.ok(f, "episode recorded");
  assert.deepEqual(Object.keys(f.files), ["sim/economy.gd"], "missing files skipped");
  assert.equal(f.provenance.author, "kie");
  const mem = memoryForTask(repo, "speed up the economy tick", ["sim/economy.gd"]);
  assert.ok(mem.some((m) => m.id === f.id && m.via === "same files"));
  let pack = compileContext(repo, "speed up economy total population", { budget: 6000 });
  const item = pack.items.find((i) => i.kind === "memory");
  assert.ok(item, "memory item present");
  assert.match(item.content, /cache province totals/);
  assert.ok(item.tokens_estimated <= Math.max(200, 6000 * 0.08) + 40);
  // Change the linked file: the entry becomes a warning, not a fact.
  writeFileSync(join(repo, "sim/economy.gd"), "# changed\n", { flag: "a" });
  git(repo, "commit", "-qam", "change economy");
  pack = compileContext(repo, "speed up economy total population", { budget: 6000 });
  const stale = pack.items.find((i) => i.kind === "memory");
  assert.match(stale.content, /STALE/);
  assert.match(stale.content, /Do not rely on it/);
  assert.doesNotMatch(stale.content, /desynced after migration/);
  assert.equal(compileContext(repo, "speed up economy", { budget: 6000, memory: false }).items.some((i) => i.kind === "memory"), false);
});
