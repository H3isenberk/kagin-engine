// Coder/Reviewer state machine against a stub `t3` that speaks T3 Code's CLI JSON.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readHistory } from "../src/knowledge/knowledge.mjs";
import { T3Runner, TaskRun } from "../src/review/orchestrator.mjs";
import { git, KIE_TOOL, tmp, writeFiles } from "./helpers/util.mjs";

const STUB = join(KIE_TOOL, "test", "helpers", "stub-t3.mjs");

function workspace() {
  const dir = join(tmp(), "game");
  writeFiles(dir, {
    "README.md": "game\n",
    "src/main.gd": "extends Node\n",
    ".kie/constitution.json": JSON.stringify({ rules: [{ id: "no-todo", severity: "error", check: { type: "forbid_pattern", files: "src/**/*.gd", pattern: "TODO", message: "no TODOs" } }] }),
  });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

async function runTask(mode, task = "Add a feature script that returns 42") {
  const home = tmp();
  process.env.KIE_HOME = home;
  process.env.STUB_MODE = mode;
  const ws = workspace();
  const runner = new T3Runner({ command: `node ${STUB}`, baseDir: join(home, "t3") });
  const run = TaskRun.create(ws, task, { runner });
  const state = await run.run();
  return { ws, home, state };
}

test("rule gate and review loop: fix round, approval, commit on the task branch only", async () => {
  const { ws, home, state } = await runTask("fix-then-approve");
  assert.equal(state.status, "done", state.failure);
  assert.equal(state.round, 1);
  assert.equal(state.steps.find((s) => s.kind === "gates").ok, false, "first round fails the TODO rule");
  assert.equal(state.steps.filter((s) => s.kind === "gates").pop().ok, true);
  assert.ok(state.commit);
  assert.deepEqual(state.files, ["src/feature.gd"], "KIE config and caches are not committed");
  assert.equal(git(ws, "rev-parse", "main").trim(), state.base, "main is untouched");
  assert.equal(git(ws, "show", `${state.branch}:src/feature.gd`), "extends Node\nfunc run():\n\treturn 42\n");
  assert.ok(!existsSync(join(ws, "src", "feature.gd")), "workspace checkout is untouched");
  const calls = readFileSync(join(home, "t3", "stub-calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(calls.map((c) => `${c.cmd} ${c.sub}`), ["project add", "thread start", "thread start", "thread send", "thread send"]);
  assert.ok(calls.every((c) => c.argv.includes("--base-dir")), "always uses KIE's own T3 home, never ~/.t3");
  assert.equal(readHistory(ws, { kind: "task" }).pop().status, "done");
});

test("stops after max rounds when the reviewer never approves", async () => {
  const { state } = await runTask("always-reject");
  assert.equal(state.status, "failed");
  assert.match(state.failure, /not approved after 3 rounds/);
  assert.ok(!state.commit);
});

test("a failed coder run fails the task with the provider's error", async () => {
  const { state } = await runTask("coder-fails");
  assert.equal(state.status, "failed");
  assert.match(state.failure, /coder run failed: provider error/);
});

test("state is saved after every step and can be reloaded", async () => {
  const { ws, state } = await runTask("fix-then-approve");
  const again = TaskRun.load(ws, state.id).state;
  assert.equal(again.status, "done");
  assert.equal(again.steps.length, state.steps.length);
  delete process.env.KIE_HOME;
  delete process.env.STUB_MODE;
});
