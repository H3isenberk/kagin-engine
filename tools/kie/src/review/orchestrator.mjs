// Coder/Reviewer workflow: a deterministic state machine that drives T3 Code threads.
//
//   prepare -> code -> gates -> review -> (fix -> gates -> review)* -> done | failed | needs_input
//
// KIE owns the workflow, the worktree and the gates; T3 Code owns provider sessions.
// Each task runs in its own git worktree on branch kie/task-<id>, created OUTSIDE the
// workspace (under ~/.kie/worktrees) so T3 sees it as its own project. Nothing is
// merged into the user's branch: the person reviews and merges the task branch.
//
// Agents are reached only through the official `t3` CLI (`t3 thread start/send --wait
// --json --output-schema`), so provider authentication stays with T3 and the provider.
//
// Workspace config (.kie/task.json, all optional):
// { "max_rounds": 3, "test_command": "godot --headless ... ", "test_timeout_s": 600,
//   "sim_scenarios": ["economy-baseline"],
//   "coder": { "provider": "codex", "model": "gpt-5.5" }, "reviewer": { "provider": "claudeAgent", "model": "..." } }
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { compileContext, renderPack } from "../context/compiler.mjs";
import { recordEpisode, recordHistory } from "../knowledge/knowledge.mjs";
import { checkRules, describeRules } from "../rules/rules.mjs";
import { kieHome, suggestSkills } from "../skills/skills.mjs";
import { classifyTask } from "../cortex/cortex.mjs";
import { runScenario } from "../sim/sim.mjs";

export const CODER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "files_changed", "tests_run", "open_questions"],
  properties: {
    summary: { type: "string", description: "What you changed and why, in a few sentences." },
    files_changed: { type: "array", items: { type: "string" } },
    tests_run: { type: "array", items: { type: "string" }, description: "Commands you ran and their outcome." },
    open_questions: { type: "array", items: { type: "string" } },
  },
};

export const REVIEWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "issues", "summary"],
  properties: {
    verdict: { type: "string", enum: ["approve", "changes_requested"] },
    summary: { type: "string" },
    issues: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "file", "message"],
        properties: {
          severity: { type: "string", enum: ["blocker", "major", "minor"] },
          file: { type: "string" },
          line: { type: "integer" },
          message: { type: "string" },
        },
      },
    },
  },
};

// KIE's own caches and the config copied into a task worktree are never committed.
const KIE_LOCAL = [".kie/chronos", ".kie/index", ".kie/metrics", ".kie/history.jsonl", ".kie/sim/results", ".kie/tasks", ".kie/knowledge/.cache"];
const addSpec = (extra = []) => ["--", ".", ...[...KIE_LOCAL, ...extra].map((p) => `:(exclude)${p}`)];

const git = (dir, args, opts = {}) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"], ...opts });

/** Runs `t3 ...` and parses the JSON it prints. Never passes or logs credentials. */
export class T3Runner {
  constructor({ command = process.env.KIE_T3_COMMAND ?? "t3", baseDir = join(kieHome(), "t3"), timeoutMs = 3 * 60 * 60 * 1000 } = {}) {
    this.command = command;
    this.baseDir = baseDir;
    this.timeoutMs = timeoutMs;
  }
  run(args, { allowExit = [0] } = {}) {
    return new Promise((res, rej) => {
      const child = spawn("/bin/sh", ["-c", `exec ${this.command} "$@"`, "t3", ...args, "--base-dir", this.baseDir], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, DO_NOT_TRACK: "1", T3CODE_TELEMETRY_ENABLED: "false", T3CODE_HOME: this.baseDir },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      const timer = setTimeout(() => child.kill("SIGTERM"), this.timeoutMs);
      child.on("error", (e) => {
        clearTimeout(timer);
        rej(new Error(`Could not start t3 (${this.command}): ${e.message}`));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (!allowExit.includes(code)) return rej(new Error(`t3 ${args[0]} ${args[1] ?? ""} exited ${code}: ${err.trim().slice(-500)}`));
        res({ code, out, err });
      });
    });
  }
  async addProject(path) {
    // Adding a folder twice fails harmlessly; any other failure shows up at thread start.
    await this.run(["project", "add", path, "--title", `KIE ${basename(path)}`], { allowExit: [0, 1] });
  }
  parse(r) {
    const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
    if (!line) {
      const hint = /modelSelection|no default model/.test(r.err) ? ' Set "coder" and "reviewer" {"provider", "model"} in .kie/task.json, or a default model for the project in T3.' : "";
      throw new Error(`t3 printed no JSON (exit ${r.code}): ${r.err.trim().slice(-300)}${hint}`);
    }
    return JSON.parse(line);
  }
  async start(cwd, message, schemaFile, { provider, model } = {}) {
    const args = ["thread", "start", cwd, message, "--wait", "--json", "--output-schema", schemaFile];
    if (provider && model) args.push("--provider", provider, "--model", model);
    // Exit 1 = run failed, 2 = waiting for an answer: both still print JSON.
    return this.parse(await this.run(args, { allowExit: [0, 1, 2] }));
  }
  async send(threadId, message, schemaFile) {
    return this.parse(await this.run(["thread", "send", threadId, message, "--wait", "--json", "--output-schema", schemaFile], { allowExit: [0, 1, 2] }));
  }
}

function taskConfig(workspace) {
  try {
    return JSON.parse(readFileSync(join(workspace, ".kie", "task.json"), "utf8"));
  } catch {
    return {};
  }
}

function runCommand(cmd, cwd, timeoutS) {
  return new Promise((res) => {
    const child = spawn("/bin/sh", ["-c", cmd], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutS * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      res({ code, tail: out.split("\n").slice(-40).join("\n") });
    });
  });
}

export async function runGates(worktree, base, cfg) {
  const gates = { ok: true, rules: null, tests: null, sims: [] };
  const rules = checkRules(worktree, { changed: true, base });
  gates.rules = { errors: rules.errors, warnings: rules.warnings, violations: rules.violations.slice(0, 30) };
  if (rules.errors) gates.ok = false;
  if (cfg.test_command) {
    const t = await runCommand(cfg.test_command, worktree, cfg.test_timeout_s ?? 600);
    gates.tests = { command: cfg.test_command, exit_code: t.code, tail: t.tail };
    if (t.code !== 0) gates.ok = false;
  }
  for (const s of cfg.sim_scenarios ?? []) {
    try {
      const r = await runScenario(worktree, s);
      gates.sims.push({ scenario: s, ok: r.ok, determinism: r.determinism, assertions: r.assertions.filter((a) => !a.ok), regression: r.regression });
      if (!r.ok) gates.ok = false;
    } catch (e) {
      gates.sims.push({ scenario: s, ok: false, error: e.message });
      gates.ok = false;
    }
  }
  return gates;
}

function gateText(g) {
  const lines = [`Gates: ${g.ok ? "PASS" : "FAIL"}`];
  lines.push(`- Constitution rules: ${g.rules.errors} errors, ${g.rules.warnings} warnings`);
  for (const v of g.rules.violations.slice(0, 15)) lines.push(`  - [${v.severity}] ${v.rule} ${v.file}${v.line ? ":" + v.line : ""}: ${v.message}`);
  if (g.tests) lines.push(`- Tests (${g.tests.command}): exit ${g.tests.exit_code}${g.tests.exit_code ? "\n" + g.tests.tail : ""}`);
  for (const s of g.sims) lines.push(`- Simulation ${s.scenario}: ${s.ok ? "pass" : "FAIL"} ${s.error ?? JSON.stringify({ determinism: s.determinism, failed: s.assertions, regression: s.regression })}`);
  return lines.join("\n");
}

// Facts Evolution learns from: task class, context budget and size, skills offered, models used.
function taskFacts(s) {
  return {
    class: classifyTask(s.task).class,
    context_budget: s.config?.context_budget ?? 8000,
    context_tokens: s.context_tokens ?? null,
    skills: s.skills ?? [],
    coder_model: s.config?.coder?.model ?? null,
    reviewer_model: s.config?.reviewer?.model ?? null,
    failed_gate: s.failed_gate ?? null,
  };
}

const STATES = ["prepare", "code", "gates", "review", "fix", "done", "failed", "needs_input"];

export class TaskRun {
  constructor(workspace, state, { runner, log = () => {} }) {
    this.workspace = workspace;
    this.state = state;
    this.runner = runner;
    this.log = log;
    this.dir = join(workspace, ".kie", "tasks", state.id);
  }
  static create(workspace, task, opts = {}) {
    workspace = resolve(workspace);
    const id = createHash("sha1").update(task + Date.now()).digest("hex").slice(0, 8);
    const cfg = { max_rounds: 3, ...taskConfig(workspace), ...(opts.config ?? {}) };
    const state = { id, task, status: "prepare", round: 0, created: new Date().toISOString(), config: cfg, steps: [] };
    const run = new TaskRun(workspace, state, opts);
    mkdirSync(run.dir, { recursive: true });
    run.save();
    return run;
  }
  static load(workspace, id, opts = {}) {
    const dir = join(resolve(workspace), ".kie", "tasks", id);
    return new TaskRun(resolve(workspace), JSON.parse(readFileSync(join(dir, "state.json"), "utf8")), opts);
  }
  save() {
    writeFileSync(join(this.dir, "state.json"), JSON.stringify(this.state, null, 1));
  }
  step(kind, data) {
    this.state.steps.push({ time: new Date().toISOString(), kind, ...data });
    this.log(`[${this.state.id}] ${kind}${data?.note ? ": " + data.note : ""}`);
    this.save();
  }
  go(status) {
    if (!STATES.includes(status)) throw new Error(`bad state ${status}`);
    this.state.status = status;
    this.save();
  }

  async prepare() {
    const s = this.state;
    s.base = git(this.workspace, ["rev-parse", "HEAD"]).trim();
    s.branch = `kie/task-${s.id}`;
    s.worktree = join(kieHome(), "worktrees", `${basename(this.workspace)}-${s.id}`);
    mkdirSync(join(kieHome(), "worktrees"), { recursive: true });
    git(this.workspace, ["worktree", "add", "-q", "-b", s.branch, s.worktree, s.base]);
    // Carry project-level KIE config (not caches) into the worktree if it is untracked.
    for (const f of ["constitution.json", "context.json", "task.json", "skills.json"]) {
      const src = join(this.workspace, ".kie", f);
      const dst = join(s.worktree, ".kie", f);
      if (existsSync(src) && !existsSync(dst)) {
        mkdirSync(join(s.worktree, ".kie"), { recursive: true });
        writeFileSync(dst, readFileSync(src));
        (s.copied ??= []).push(`.kie/${f}`);
      }
    }
    const pack = compileContext(s.worktree, s.task, { budget: s.config.context_budget ?? 8000 });
    s.context_tokens = pack.used_tokens_estimated;
    writeFileSync(join(this.dir, "context.md"), renderPack(pack));
    s.context = { id: pack.id, items: pack.items.length, tokens_estimated: pack.used_tokens_estimated };
    s.skills = suggestSkills(this.workspace, s.task, pack.items.map((i) => i.path), 3).map((x) => x.name);
    writeFileSync(join(this.dir, "coder.schema.json"), JSON.stringify(CODER_SCHEMA));
    writeFileSync(join(this.dir, "reviewer.schema.json"), JSON.stringify(REVIEWER_SCHEMA));
    await this.runner.addProject(s.worktree);
    this.step("prepared", { note: `worktree ${s.worktree} on ${s.branch}, context ${pack.items.length} items ~${pack.used_tokens_estimated} tokens` });
    this.go("code");
  }

  coderPrompt() {
    const s = this.state;
    const rules = describeRules(s.worktree);
    return [
      `You are the Coder in a KIE Coder/Reviewer workflow. Work only inside ${s.worktree}.`,
      `Task: ${s.task}`,
      `A context pack compiled for this task is at ${join(this.dir, "context.md")}. Read it first; it lists the relevant files with reasons. Use the kie MCP tools (kie_context, kie_knowledge_search, godot_*) for more instead of reading whole folders.`,
      s.skills.length ? `Skills that may help (load with kie_skill_load): ${s.skills.join(", ")}.` : "",
      rules ? `Project rules (checked automatically after you finish):\n${rules}` : "",
      "Do not commit; KIE commits the task branch after review. Run the relevant tests if you can.",
      "Reply with the structured summary.",
    ].filter(Boolean).join("\n\n");
  }

  reviewerPrompt(gates) {
    const s = this.state;
    let diff = "";
    try {
      git(s.worktree, ["add", "-A", "-N", ...addSpec(s.copied)]);
      diff = git(s.worktree, ["diff", s.base]);
    } catch (e) {
      diff = `(diff failed: ${e.message})`;
    }
    if (diff.length > 60000) diff = diff.slice(0, 60000) + "\n... (diff truncated; read the files for the rest)";
    return [
      `You are the Reviewer in a KIE Coder/Reviewer workflow, independent from the Coder. Do not edit files.`,
      `Task: ${s.task}`,
      `Worktree: ${s.worktree} (base ${s.base.slice(0, 10)}).`,
      `Coder's summary: ${JSON.stringify(s.last_coder ?? {})}`,
      gateText(gates),
      `Diff:\n\`\`\`diff\n${diff}\n\`\`\``,
      "Approve only if the change does the task, is correct, keeps the project's rules and has no blocker or major issue. Reply with the structured verdict.",
    ].join("\n\n");
  }

  async code() {
    const s = this.state;
    const r = await this.runner.start(s.worktree, this.coderPrompt(), join(this.dir, "coder.schema.json"), s.config.coder ?? {});
    s.coder_thread = r.threadId;
    s.last_coder = r.output ?? null;
    this.step("coder", { thread: r.threadId, run_status: r.status, note: r.output?.summary ?? r.error ?? r.status });
    if (r.status === "waiting") return this.go("needs_input");
    if (r.status !== "completed") return this.fail(`coder run ${r.status}: ${r.error ?? ""}`);
    this.go("gates");
  }

  async gates() {
    const g = await runGates(this.state.worktree, this.state.base, this.state.config);
    this.state.last_gates = g;
    if (!g.ok) this.state.failed_gate = g.rules.errors ? "rules" : g.tests?.exit_code ? "tests" : g.sims.some((x) => !x.ok) ? "simulation" : "other";
    writeFileSync(join(this.dir, `gates-${this.state.round}.json`), JSON.stringify(g, null, 1));
    this.step("gates", { ok: g.ok, note: `${g.ok ? "pass" : "fail"}: ${g.rules.errors} rule errors${g.tests ? `, tests exit ${g.tests.exit_code}` : ""}` });
    this.go("review");
  }

  async review() {
    const s = this.state;
    const prompt = this.reviewerPrompt(s.last_gates);
    const r = s.reviewer_thread
      ? await this.runner.send(s.reviewer_thread, prompt, join(this.dir, "reviewer.schema.json"))
      : await this.runner.start(s.worktree, prompt, join(this.dir, "reviewer.schema.json"), s.config.reviewer ?? {});
    s.reviewer_thread = r.threadId;
    s.last_review = r.output ?? null;
    this.step("reviewer", { thread: r.threadId, run_status: r.status, verdict: r.output?.verdict, note: r.output?.summary ?? r.error ?? r.status });
    if (r.status === "waiting") return this.go("needs_input");
    if (r.status !== "completed" || !r.output) return this.fail(`reviewer run ${r.status}: ${r.error ?? "no structured output"}`);
    const blocking = (r.output.issues ?? []).filter((i) => i.severity !== "minor");
    if (r.output.verdict === "approve" && s.last_gates.ok && blocking.length === 0) return this.finish();
    if (s.round + 1 >= s.config.max_rounds) return this.fail(`not approved after ${s.config.max_rounds} rounds`);
    this.go("fix");
  }

  async fix() {
    const s = this.state;
    s.round++;
    const issues = (s.last_review?.issues ?? []).map((i) => `- [${i.severity}] ${i.file}${i.line ? ":" + i.line : ""}: ${i.message}`).join("\n");
    const msg = [`Review round ${s.round}: changes requested.`, s.last_review?.summary ?? "", issues, s.last_gates.ok ? "" : gateText(s.last_gates), "Fix these and reply with the structured summary again."].filter(Boolean).join("\n\n");
    const r = await this.runner.send(s.coder_thread, msg, join(this.dir, "coder.schema.json"));
    s.last_coder = r.output ?? null;
    this.step("coder-fix", { round: s.round, run_status: r.status, note: r.output?.summary ?? r.error ?? r.status });
    if (r.status === "waiting") return this.go("needs_input");
    if (r.status !== "completed") return this.fail(`coder fix run ${r.status}`);
    this.go("gates");
  }

  finish() {
    const s = this.state;
    git(s.worktree, ["add", "-A", ...addSpec(s.copied)]);
    const staged = git(s.worktree, ["diff", "--cached", "--name-only"]).trim();
    if (staged) {
      git(s.worktree, ["-c", "user.name=KIE", "-c", "user.email=kie@localhost", "commit", "-q", "-m", `${s.task.split("\n")[0].slice(0, 70)}\n\nKIE task ${s.id}. Coder thread ${s.coder_thread}, reviewer thread ${s.reviewer_thread}, ${s.round} fix rounds.`]);
      s.commit = git(s.worktree, ["rev-parse", "HEAD"]).trim();
    }
    s.files = staged ? staged.split("\n") : [];
    this.step("done", { note: staged ? `committed ${s.commit.slice(0, 10)} on ${s.branch}` : "approved with no changes" });
    this.go("done");
    recordHistory(this.workspace, { kind: "task", id: s.id, task: s.task.slice(0, 200), status: "done", branch: s.branch, commit: s.commit ?? null, rounds: s.round, files: s.files, ...taskFacts(s) });
    recordEpisode(this.workspace, { title: `Task done: ${s.task.slice(0, 150)}`, body: `Task ${s.id} finished in ${s.round} round(s) on branch ${s.branch}${s.commit ? ` (commit ${s.commit})` : ""}. Files: ${(s.files ?? []).join(", ") || "none"}. Not merged automatically; a person reviews the branch.`, files: s.files ?? [], evidence: [`task:${s.id}`], tags: ["task"] });
  }

  fail(reason) {
    this.state.failure = reason;
    this.step("failed", { note: reason });
    this.go("failed");
    recordHistory(this.workspace, { kind: "task", id: this.state.id, task: this.state.task.slice(0, 200), status: "failed", reason, branch: this.state.branch, rounds: this.state.round ?? 0, ...taskFacts(this.state) });
    recordEpisode(this.workspace, { kind: "failed-approach", title: `Task failed: ${this.state.task.slice(0, 150)}`, body: `Task ${this.state.id} failed after ${this.state.round ?? 0} round(s): ${String(reason).slice(0, 1500)}\nBranch: ${this.state.branch ?? "none"}. Check this before retrying the same approach.`, files: this.state.files ?? [], evidence: [`task:${this.state.id}`], tags: ["task"] });
  }

  /** Advance until a terminal state. Resumable: state is saved after every step. */
  async run() {
    while (!["done", "failed", "needs_input"].includes(this.state.status)) {
      try {
        await this[this.state.status]();
      } catch (e) {
        this.fail(`${this.state.status}: ${e.message}`);
      }
    }
    return this.state;
  }
}

export function listTasks(workspace) {
  const dir = join(resolve(workspace), ".kie", "tasks");
  if (!existsSync(dir)) return [];
  return execFileSync("ls", [dir], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .map((id) => {
      try {
        const s = JSON.parse(readFileSync(join(dir, id, "state.json"), "utf8"));
        return { id, status: s.status, round: s.round, task: s.task.split("\n")[0].slice(0, 80), branch: s.branch, created: s.created };
      } catch {
        return { id, status: "unreadable" };
      }
    });
}
