#!/usr/bin/env node
// A stand-in for the `t3` CLI, for orchestrator tests only. It speaks the same JSON as
// `t3 thread start/send --wait --json --output-schema` and edits files like a coder would.
// STUB_MODE: fix-then-approve (default) | always-reject | coder-fails
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const bi = argv.indexOf("--base-dir");
const baseDir = bi >= 0 ? argv[bi + 1] : "/tmp/stub-t3";
mkdirSync(baseDir, { recursive: true });
const statePath = join(baseDir, "stub-state.json");
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { threads: {}, n: 0, projects: [] };
const save = () => writeFileSync(statePath, JSON.stringify(state));
const log = (x) => appendFileSync(join(baseDir, "stub-calls.jsonl"), JSON.stringify(x) + "\n");
const mode = process.env.STUB_MODE ?? "fix-then-approve";
const [cmd, sub] = argv;
log({ cmd, sub, argv: argv.filter((a) => a.length < 200) });

if (cmd === "project" && sub === "add") {
  state.projects.push(argv[2]);
  save();
  process.exit(0);
}
if (cmd !== "thread") process.exit(3);
const schemaFile = argv[argv.indexOf("--output-schema") + 1];
const role = schemaFile.includes("reviewer") ? "reviewer" : "coder";
let id;
let thread;
if (sub === "start") {
  id = `thread-${++state.n}`;
  thread = state.threads[id] = { cwd: argv[2], role, turns: 0 };
} else {
  id = argv[2];
  thread = state.threads[id];
}
thread.turns++;
const result = { threadId: id, runId: `run-${id}-${thread.turns}`, status: "completed", reply: "ok", error: null };
if (role === "coder") {
  if (mode === "coder-fails") {
    Object.assign(result, { status: "failed", reply: null, error: "provider error (stub)" });
  } else {
    const first = thread.turns === 1;
    mkdirSync(join(thread.cwd, "src"), { recursive: true });
    writeFileSync(join(thread.cwd, "src", "feature.gd"), first ? "extends Node\n# TODO finish\nfunc run():\n\tpass\n" : "extends Node\nfunc run():\n\treturn 42\n");
    result.output = { summary: first ? "Added feature.gd" : "Removed the TODO and returned a value", files_changed: ["src/feature.gd"], tests_run: [], open_questions: [] };
  }
} else {
  const approve = mode !== "always-reject" && thread.turns >= 2;
  result.output = approve
    ? { verdict: "approve", summary: "Looks correct.", issues: [] }
    : { verdict: "changes_requested", summary: "Not done yet.", issues: [{ severity: "major", file: "src/feature.gd", line: 2, message: "Remove the TODO and implement run()." }] };
}
save();
process.stdout.write(JSON.stringify(result) + "\n");
process.exit(result.status === "completed" ? 0 : 1);
