#!/usr/bin/env node
// kie: the Kagin Engine command line and MCP server.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BridgeClient } from "../src/bridge-client.mjs";
import { architectureMap, compileContext, expandContext, prepare, renderPack, search } from "../src/context/compiler.mjs";
import { buildIndex, loadIndex } from "../src/context/index.mjs";
import { blenderToolDefs } from "../src/blender/tools.mjs";
import { engineToolDefs } from "../src/engine-tools.mjs";
import { diagnosticPack, loadSimResult } from "../src/debug/debugger.mjs";
import { insideWorkspace } from "../src/project.mjs";
import { addKnowledge, editKnowledge, KINDS, LAYERS, listKnowledge, memoryAsOf, memoryForTask, readHistory, reconfirmKnowledge, searchKnowledge } from "../src/knowledge/knowledge.mjs";
import { serveMcp } from "../src/mcp-server.mjs";
import { report } from "../src/observatory/observatory.mjs";
import { findProject, findWorkspace } from "../src/project.mjs";
import { listTasks, T3Runner, TaskRun } from "../src/review/orchestrator.mjs";
import { checkRules, describeRules } from "../src/rules/rules.mjs";
import { listScenarios, runScenario, saveBaseline } from "../src/sim/sim.mjs";
import * as skills from "../src/skills/skills.mjs";

const VERSION = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version;

const HELP = `kie ${VERSION}: Kagin Engine tools

Usage: kie <command> [options]

Context
  index [--json]                       Build or update the project index (.kie/index)
  context "<task>" [--budget N] [--paths-only] [--json]
                                        Compile a task-specific context pack
  context-expand <path> [--symbol name] [--lines a-b] [--level 2|3|4]
                                        More detail for one file: span, whole file + neighbours, history
  map [--budget N]                      Level 0 architecture map (modules and their dependencies)
  search "<query>" [--limit N]          Ranked file search
Engine (needs the KIE editor running on this project)
  engine <method> [json-params]         Call an Engine Intelligence Bridge method, e.g. engine scene.tree
Skills
  skill list | search <q> | info <name> | load <name> [resource]
  skill install <dir|file.kieskill> [--trust] [--force] | remove <name>
  skill new <dir> <name> | validate <dir> | test <dir> | pack <dir> [--out D]
  skill enable <name> | disable <name>
Knowledge and history
  prepare "<task>" [--budget N]        Cortex: classify, route, context, skills, tests, rules, without a model
  evolution [CLASS] | analyse | set <class> <context_budget|skill|coder_model> <value>   Policy advice from history
  players [--policies a,b] [--seeds 1,2,3] [--ticks N] [--params JSON]   Synthetic players: policy outcomes + balance anomalies
  genesis list | check|run|test|docs|deps <model> [--seed N] [--ticks N] [--params JSON] | diff <a.json> <b.json>
                                        Genesis: declarative mechanics in .kie/genesis/<model>.json
  map <model> [--max-states N] [--max-depth N] [--step-ticks N] [--params JSON] [--json]
                                        Gameplay Cartographer: bounded state exploration of a Genesis model
  multiverse <model> [--sweep JSON] [--seeds 1,2] [--policies none,random,always:<action>] [--ticks N] [--workers N] [--json]
                                        Multiverse: scenario grid, outcome clusters, sensitivity, anomalies
  adaptive bench [--districts N] [--households N] [--ticks N] [--seeds 1,2,3] [--compare] [--coarse]
                                        Adaptive Simulation Kernel: error of each level against full detail, with
                                        confidence intervals and a noise floor (--compare adds the first version)
  adaptive scale [--people 1000,10000,50000,100000] [--households N] [--ticks N]
                                        time, throughput and memory by population size
  forge list | run <experiment> [--sizes a,b] [--reps N] [--json]
                                        Forge: compare algorithm implementations on identical seeded inputs
  zerocopy [--entities N] [--tsan]      Zero-Copy Runtime Lab (C++): layout, buffer sync, triple-buffer hand-off
  zerocopy gdext [--entities N,..] [--frames N] [--awake PCT] [--sanitize]
                                        GDExtension lab: C++ sim -> MultiMesh hand-off paths, run in Godot headless
  hardware [--quick] [--save] [--json]  Hardware Genome: measure this machine; checks .kie/budgets.json if present
  impact [FILES...] [--base REF] [--depth N] [--json]   Oracle: what a change can affect (confirmed vs heuristic)
  assets classify [folder] [--out FILE] Read-only asset index: kind, pack, inferred tags, references, exact duplicates,
                                        LOD sets, texture sizes, triangle counts. Never renames or moves an asset
  singularity [--limit N] [--sources health,spectre,assets] [--budget-ms N]
                                        Bounded improvement report from the read-only analysers; changes nothing
  compute run <jobs.json> | compute map <command words> :: <items...> [--workers N] [--timeout-ms N] [--retries N]
                                        Run many kie analysis jobs on local worker processes (no remote workers)
  connect [--sim res://x.gd] [--step method] [--force] [--ticks N]
                                        Connect a game: find its simulation, write kie/adapter.gd and .kie/twin.json, prove
                                        that it works | connect --check | connect --list
  story [--break EXPR] [--seed N] [--params JSON] [--ticks N] [--repeats N] [--verify-seeds a,b]
                                        Explain a failure: causes, parallel futures and flows in one HTML page
  causes [--break EXPR] [--seed N] [--params JSON] [--ticks N] [--every N] [--at T] [--levers a,b] [--verify-seeds a,b]
                                        Cause Finder: tries every lever of .kie/twin.json on the same world; what would
                                        have prevented the failure, how little was enough, and until when
  futures --options JSON [--at T] [--ticks N] [--repeats N] [--seed N] [--params JSON] [--fail EXPR]
                                        Parallel Futures: each choice played on from one moment under the same luck
  balance [--seeds 1,2,3] [--ticks N] [--levels N] [--only a,b] [--params JSON]
                                        Balance Hunter: choices without a trade-off, cliffs, dead and hopeless settings
  xray <trace> [--resource R]           Economy X-ray: sources, sinks, full routes, circles, what runs dry
  report <trace>                        Story Report (HTML) of a recorded run
  health [--json]                       Immune System: project health report (exit 1 on errors)
  spectre [scene] [--json]              Spectre: static scene checks (missing resources, broken node trees, bad transforms, bodies without shapes)
  proof <spec> [--cases N] [--seed N]   Property-based checks from .kie/proof/<spec>.json (shrinks failures)
  nemesis [<spec>] [--cases N]          Adversarial corner cases (all-min/all-max parameters, long runs)
  chronos record [--seed N] [--params JSON] [--ticks N] [--every N] [--break EXPR] [--max-mb N]
          | branch <id> --at T [--params JSON] [--seed N] | compare <a> <b> | diverge <a> <b>
          | inspect <id> <tick> | list | rm <id>        Time-travel timelines (needs "chronos" in .kie/twin.json)
  chronos investigate --break EXPR --change JSON [--seed N] [--params JSON] [--ticks N] [--verify-seeds a,b]
                                        Find the failure tick, its recorded causes, restore before them, replay with the
                                        change, bisect the point of no return; recorded / statistical / counterfactual /
                                        unverified statements are kept apart
  debug [--log FILE|-] [--sim latest|FILE] [--budget N] [--json]   compact diagnostic pack (Semantic Debugger)
  knowledge add --kind K --title T --body B [--file F ...] [--lock] | list [--kind K] | search <q> [--layer L] | reconfirm <id>
            | edit <id> [--title T] [--body B] [--status S] [--lock|--unlock] | as-of <ISO time> | layers
  history [--kind K] [--limit N]
Rules
  rules [--changed] [--base REF] [--json]   Check the Engineering Constitution (.kie/constitution.json)
Simulation
  sim list | sim run <scenario> [--jobs N] [--record] [--json] | sim baseline <result-file>
World Observatory and Causality (traces from scenarios with "world", or --kie-world=<file>)
  world summary <trace> | events <trace> [--type T] [--entity E] [--from N] [--to N]
  world series <trace> <name> [--bucket N] | entity <trace> <id> [--at N] | flows <trace>
  world anomalies <trace> <series> | world outliers <trace> <field> | world diverge <traceA> <traceB>
  why <trace> (<event-id> | --type T [--entity E]) | why-series <trace> <series> [--from N --to N]
Digital Twin and Research Lab
  twin snapshot --at N [--seed S] [--param k=v ...] | twin run <snapshot> --ticks N [--seed S ...] [--param k=v ...]
  lab list | lab run <experiment>
Coder/Reviewer
  task run "<task>" [--max-rounds N]    Drive a T3 Coder thread and an independent Reviewer thread
  task resume <id> | task list | task show <id>
Measurement
  tokens [--json]                       Token Observatory (provider logs on this machine + KIE metrics)
  bench retrieval [--count N] [--budget N] [--out file]
Operations
  doctor [--json]                       Check the toolchain, T3, skills and the engine bridge
  backup [--dest DIR] | backup list | backup restore <backup-dir> <new-folder>
  licenses [--json]                     Audit third-party components and their licenses
Model Studio (needs Blender)
  model check <recipe.json> [--params JSON]   Build in memory, measure, take a picture; writes nothing to the project
  model build <recipe.json> --out res://x.glb [--blend-out F] [--params JSON] [--allow-problems]
  model look <file.blend|.glb|.gltf>    Four views in one picture | model list
Blender (separate app, Blender 4.5 LTS recommended)
  blender status [--selftest] | discover | use <path-to-blender>
  blender bake <file.blend> [--objects a,b] [--resolution 1024] [--samples 4] [--channels baseColor,normal] [--uv smart|existing]
  blender info <file.blend> [--summary] | lint <file.blend> [--max-tris N]
  blender export <file.blend> <res://out.glb|.gltf> [--objects a,b] [--format GLB|GLTF_SEPARATE]
  blender link <file.blend> <res://out.glb> | links | unlink <id> | sync [--force]
  blender open <file.blend> [--link res://out.glb]   Open in Blender; each save re-exports
  blender allow-scripts [--minutes N]   Allow agents' blender_run_script here for N minutes (0 revokes)
  blender run <script.py> [--blend F] [--save]
  blender analyze|materials <file.blend> | procgen <generator> [--seed N] [--out res://x.glb] [--blend-out F]
Assets (Asset Compiler, .kie/assets.json)
  asset add <id> <file.blend> <res://out.glb> [--category prop|vehicle|building|hero] [--collision box|convex|mesh] [--lods 0.5,0.25] [--bake 1024]
  asset status | build [<id>] [--force] | history [<id>] | clean <id> [--all] | prune | validate <file.gltf|glb> | imported <res://path>
Integration
  mcp                                   Run the KIE MCP server on stdio (engine + intelligence tools)
  version

Workspace = nearest folder with .kie/ or .git/ above the current directory (override with --root).`;

process.stdout.on("error", (e) => {
  if (e.code === "EPIPE") process.exit(0); // e.g. piped into head
  throw e;
});
const out = (x, json) => process.stdout.write((json || typeof x !== "string" ? JSON.stringify(x, null, 2) : x) + "\n");

function opts(argv, spec) {
  return parseArgs({ args: argv, allowPositionals: true, strict: false, options: { json: { type: "boolean" }, root: { type: "string" }, ...spec } });
}

function summarizeTimeline(t) {
  return { ...t, snaps: `${t.snaps.length} snapshots, ticks ${t.snaps[0]?.tick ?? "-"}..${t.snaps.at(-1)?.tick ?? "-"}`, last: t.snaps.at(-1) ?? null };
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return out(HELP);
  if (cmd === "version" || cmd === "--version") return out(VERSION);
  const peek = opts(rest, {}).values;
  const ws = () => resolve(peek.root ?? findWorkspace(process.cwd()) ?? process.cwd());

  switch (cmd) {
    case "index": {
      const { stats } = buildIndex(ws(), { log: (m) => process.stderr.write(m + "\n") });
      return out(peek.json ? stats : `Indexed ${stats.files} files (${stats.indexed} re-indexed, ${stats.reused} unchanged, ${stats.removed} removed) in ${stats.ms} ms.`, peek.json);
    }
    case "context": {
      const { values, positionals } = opts(rest, { budget: { type: "string" }, "paths-only": { type: "boolean" } });
      const task = positionals.join(" ");
      if (!task) throw new Error('Usage: kie context "<task>"');
      const pack = compileContext(ws(), task, { budget: Number(values.budget ?? 8000) });
      return values.json ? out(pack, true) : out(renderPack(pack, { withContent: !values["paths-only"] }));
    }
    case "context-expand": {
      const { values, positionals } = opts(rest, { symbol: { type: "string" }, lines: { type: "string" }, level: { type: "string" }, budget: { type: "string" } });
      if (!positionals[0]) throw new Error("Usage: kie context-expand <path> [--symbol name] [--lines a-b] [--level 2|3|4] [--budget N]");
      const r = expandContext(ws(), { path: positionals[0], symbol: values.symbol, lines: values.lines ? values.lines.split("-").map(Number) : null, level: Number(values.level ?? 2), budget: Number(values.budget ?? 4000) });
      return values.json ? out(r, true) : out(r.content);
    }
    case "map": {
      const { values } = opts(rest, { budget: { type: "string" }, depth: { type: "string" } });
      const root = ws();
      const r = architectureMap(prepare(loadIndex(root) ?? buildIndex(root).index), { budget: Number(values.budget ?? 1200), depth: Number(values.depth ?? 2) });
      return values.json ? out(r, true) : out(r.content);
    }
    case "search": {
      const { values, positionals } = opts(rest, { limit: { type: "string" } });
      const root = ws();
      const index = loadIndex(root) ?? buildIndex(root).index;
      const res = search(prepare(index), positionals.join(" "), { limit: Number(values.limit ?? 15) });
      return values.json ? out(res, true) : out(res.map((r) => `${r.score.toFixed(2)}  ${r.path}  ${[...r.symbols.slice(0, 3), ...r.terms.slice(0, 4)].join(" ")}`).join("\n"));
    }
    case "engine": {
      const [method, params] = opts(rest, {}).positionals;
      const project = findProject(process.cwd());
      if (!project) throw new Error("No project.godot at or above this folder.");
      const c = await BridgeClient.fromProject(project).open();
      try {
        return out(await c.call(method ?? "bridge.info", params ? JSON.parse(params) : {}, 600000), true);
      } finally {
        c.close();
      }
    }
    case "skill":
      return skillCmd(rest, ws);
    case "debug": {
      const { values } = opts(rest, { log: { type: "string" }, sim: { type: "string" }, budget: { type: "string" }, json: { type: "boolean" } });
      const root = ws();
      const log = values.log ? readFileSync(values.log === "-" ? 0 : values.log, "utf8") : "";
      const sim = values.sim ? loadSimResult(root, values.sim) : null;
      if (values.sim && !sim) throw new Error("No simulation result found (run `kie sim run <scenario>` first).");
      const pack = diagnosticPack(root, { log, sim, budget: values.budget ? +values.budget : 3000 });
      if (values.json) return out({ ...pack, text: undefined }, true);
      process.stdout.write(pack.text + "\n");
      return;
    }
    case "blender":
      return blenderCmd(rest, ws);
    case "asset":
      return assetCmd(rest, ws);
    case "knowledge": {
      const { values, positionals } = opts(rest, { kind: { type: "string" }, layer: { type: "string" }, title: { type: "string" }, body: { type: "string" }, status: { type: "string" }, file: { type: "string", multiple: true }, supersedes: { type: "string" }, lock: { type: "boolean" }, unlock: { type: "boolean" } });
      const [sub, ...args] = positionals;
      const root = ws();
      if (sub === "add") return out(addKnowledge(root, { kind: values.kind, title: values.title, body: values.body, files: values.file ?? [], supersedes: values.supersedes, locked: Boolean(values.lock) }), true);
      if (sub === "edit") return out(editKnowledge(root, args[0], { title: values.title, body: values.body, status: values.status, locked: values.lock ? true : values.unlock ? false : undefined }), true);
      if (sub === "as-of") return out(memoryAsOf(root, args[0]), true);
      if (sub === "layers") return out(LAYERS, true);
      if (sub === "list") return out(listKnowledge(root, { kind: values.kind }), true);
      if (sub === "search") return out(searchKnowledge(root, args.join(" "), { kind: values.kind, layer: values.layer }), true);
      if (sub === "reconfirm") return out(reconfirmKnowledge(root, args[0]), true);
      throw new Error(`Usage: kie knowledge add|list|search|reconfirm|edit|as-of|layers. Kinds: ${KINDS.join(", ")}`);
    }
    case "history": {
      const { values } = opts(rest, { kind: { type: "string" }, limit: { type: "string" } });
      return out(readHistory(ws(), { kind: values.kind, limit: Number(values.limit ?? 50) }), true);
    }
    case "rules": {
      const { values } = opts(rest, { changed: { type: "boolean" }, base: { type: "string" }, describe: { type: "boolean" } });
      if (values.describe) return out(describeRules(ws()) || "No rules in .kie/constitution.json.");
      const r = checkRules(ws(), { changed: values.changed, base: values.base });
      if (values.json) out(r, true);
      else {
        for (const v of r.violations) out(`${v.severity.padEnd(5)} ${v.rule}  ${v.file}${v.line ? ":" + v.line : ""}  ${v.message}`);
        out(`${r.checked_files} files, ${r.rules} rules: ${r.errors} errors, ${r.warnings} warnings.`);
      }
      process.exitCode = r.errors ? 1 : 0;
      return;
    }
    case "sim": {
      const { values, positionals } = opts(rest, { jobs: { type: "string" }, record: { type: "boolean" } });
      const [sub, name] = positionals;
      const root = ws();
      if (sub === "list") return out(listScenarios(root), true);
      if (sub === "baseline") return out({ baseline: saveBaseline(root, resolve(name)) }, true);
      if (sub === "run") {
        const r = await runScenario(root, name, { record: values.record, jobs: values.jobs ? Number(values.jobs) : undefined, log: (m) => process.stderr.write(m + "\n") });
        if (values.json) out(r, true);
        else {
          out(`${r.scenario}: ${r.ok ? "PASS" : "FAIL"} (${r.runs} runs, ${r.wall_ms} ms)`);
          if (r.determinism) out(`  determinism: ${!r.determinism.checked ? "NOT CHECKED (no KIE_STATE checkpoints)" : r.determinism.deterministic ? "same state hashes" : "DIVERGED at " + r.determinism.first_divergence} over ${r.determinism.checkpoints} checkpoints`);
          for (const g of r.groups) {
            out(`  params ${JSON.stringify(g.params)}: ${g.runs} runs, ${g.failed_runs} failed`);
            for (const [m, st] of Object.entries(g.metrics)) if (st) out(`    ${m}: mean ${st.mean} min ${st.min} max ${st.max} sd ${st.stddev}`);
            for (const e of g.errors) out(`    error: ${e}`);
          }
          for (const a of r.assertions.filter((x) => !x.ok)) out(`  assertion failed: ${a.agg ?? "mean"}(${a.metric}) ${a.op} ${a.value}, got ${a.actual} for ${JSON.stringify(a.params)}`);
          for (const x of r.regression ?? []) if (x.regressed) out(`  changed beyond baseline tolerance: ${JSON.stringify(x.params)} ${x.metric} ${x.baseline} -> ${x.current} (${x.change_pct}%)`);
          out(`  results: ${r.result_file}`);
        }
        process.exitCode = r.ok ? 0 : 1;
        return;
      }
      throw new Error("Usage: kie sim list | run <scenario> | baseline <result-file>");
    }
    case "task": {
      const { values, positionals } = opts(rest, { "max-rounds": { type: "string" } });
      const [sub, ...args] = positionals;
      const root = ws();
      const log = (m) => process.stderr.write(m + "\n");
      const runner = new T3Runner();
      if (sub === "list") return out(listTasks(root), true);
      if (sub === "show") return out(TaskRun.load(root, args[0]).state, true);
      let run;
      if (sub === "run") run = TaskRun.create(root, args.join(" "), { runner, log, config: values["max-rounds"] ? { max_rounds: Number(values["max-rounds"]) } : {} });
      else if (sub === "resume") {
        run = TaskRun.load(root, args[0], { runner, log });
        if (run.state.status === "needs_input") run.go(run.state.reviewer_thread ? "review" : "code");
      } else throw new Error('Usage: kie task run "<task>" | resume <id> | list | show <id>');
      const s = await run.run();
      out(values.json ? s : `Task ${s.id}: ${s.status}${s.commit ? `, committed ${s.commit.slice(0, 10)} on ${s.branch}` : ""}${s.failure ? ` (${s.failure})` : ""}\nWorktree: ${s.worktree}`, values.json);
      process.exitCode = s.status === "done" ? 0 : 1;
      return;
    }
    case "tokens": {
      const r = report(ws());
      if (peek.json) return out(r, true);
      const p = r.providers;
      out(`Token Observatory for ${r.workspace}`);
      out(`Claude Code (reported): ${p.claude.available ? `${p.claude.sessions} sessions, input ${p.claude.input}, output ${p.claude.output}, cache read ${p.claude.cache_read}, cache write ${p.claude.cache_write}, ${p.claude.file_reads} file reads (${p.claude.repeated_file_reads} repeated)` : "no session logs found"}`);
      out(`Codex (reported): ${p.codex.available ? `${p.codex.sessions} sessions, input ${p.codex.input}, output ${p.codex.output}, cache read ${p.codex.cache_read}` : "no session logs found"}`);
      out(`Cache hit ratio: ${r.cache_hit_ratio ?? "n/a"}`);
      out(`KIE tools (measured, tokens estimated): ${r.kie.tool_calls} calls, ${r.kie.tool_errors} errors, ${r.kie.skill_loads} skill loads`);
      for (const [t, b] of Object.entries(r.kie.by_tool)) out(`  ${t}: ${b.calls} calls, ~${b.result_tokens_estimated} tokens returned`);
      return;
    }
    case "bench": {
      const { values, positionals } = opts(rest, { count: { type: "string" }, skip: { type: "string" }, budget: { type: "string" }, out: { type: "string" } });
      if (positionals[0] !== "retrieval") throw new Error("Usage: kie bench retrieval [--count N] [--skip N] [--budget N] [--out file]");
      const { runBenchmark } = await import("../src/bench/retrieval.mjs");
      const r = runBenchmark(ws(), { count: Number(values.count ?? 20), skip: Number(values.skip ?? 0), budget: Number(values.budget ?? 8000), log: (m) => process.stderr.write(m + "\n") });
      if (values.out) writeFileSync(values.out, JSON.stringify(r, null, 2));
      return out(values.json || values.out ? { cost: r.cost, summary: r.summary } : r, true);
    }
    case "world":
    case "why":
    case "why-series": {
      const T = await import("../src/world/trace.mjs");
      const C = await import("../src/world/causality.mjs");
      const { values, positionals } = opts(rest, { type: { type: "string" }, entity: { type: "string" }, from: { type: "string" }, to: { type: "string" }, bucket: { type: "string" }, at: { type: "string" }, sys: { type: "string" }, limit: { type: "string" } });
      const num = (v) => (v === undefined ? undefined : Number(v));
      if (cmd === "why") {
        const t = await T.loadTraceStream(positionals[0]);
        const target = positionals[1] ? Number(positionals[1]) : { type: values.type, entity: values.entity };
        return out(C.why(t, target), true);
      }
      if (cmd === "why-series") {
        const t = await T.loadTraceStream(positionals[0]);
        return out(C.whySeries(t, positionals[1], { from: num(values.from), to: num(values.to), bucket: num(values.bucket) ?? 30 }), true);
      }
      const [sub, file, arg] = positionals;
      if (sub === "diverge") return out(C.firstDivergence(await T.loadTraceStream(file), await T.loadTraceStream(arg)), true);
      const t = await T.loadTraceStream(file);
      const range = { from: num(values.from) ?? -Infinity, to: num(values.to) ?? Infinity };
      switch (sub) {
        case "summary": return out(T.summary(t), true);
        case "events": return out(T.events(t, { type: values.type, sys: values.sys, entity: values.entity, ...range, limit: num(values.limit) ?? 50 }), true);
        case "series": return out(T.series(t, arg, { ...range, bucket: num(values.bucket) ?? 1 }), true);
        case "entity": return out(T.entityAt(t, arg, num(values.at) ?? Infinity), true);
        case "flows": return out(T.flows(t, range), true);
        case "anomalies": return out(T.anomalies(t, arg), true);
        case "outliers": return out(T.entityOutliers(t, arg, { tick: num(values.at) ?? null }), true);
        default: throw new Error("Usage: kie world summary|events|series|entity|flows|anomalies|outliers|diverge <trace> ...");
      }
    }
    case "prepare": {
      const { prepareTask } = await import("../src/cortex/cortex.mjs");
      const { values, positionals } = opts(rest, { budget: { type: "string" } });
      return out(prepareTask(ws(), positionals.join(" "), { budget: values.budget ? +values.budget : null }), true);
    }
    case "evolution": {
      const E = await import("../src/evolution/evolution.mjs");
      const { values, positionals } = opts(rest, { class: { type: "string" } });
      const [sub, ...args] = positionals;
      if (sub === "analyse" || sub === "analyze") return out(E.analyse(ws()), true);
      if (sub === "set") return out(E.setOverride(ws(), args[0], args[1], args[1] === "context_budget" ? +args[2] : args[2]), true);
      return out(E.recommend(ws(), { class: values.class ?? sub ?? "general" }), true);
    }
    case "players": {
      const { runPlayers } = await import("../src/players/players.mjs");
      const { values } = opts(rest, { seeds: { type: "string" }, ticks: { type: "string" }, policies: { type: "string" }, params: { type: "string" } });
      return out(await runPlayers(ws(), { seeds: values.seeds ? values.seeds.split(",").map(Number) : undefined, ticks: values.ticks ? +values.ticks : undefined, policies: values.policies ? values.policies.split(",") : null, params: values.params ? JSON.parse(values.params) : {} }), true);
    }
    case "genesis": {
      const G = await import("../src/genesis/genesis.mjs");
      const { values, positionals } = opts(rest, { seed: { type: "string" }, ticks: { type: "string" }, params: { type: "string" } });
      const [sub, name, other] = positionals;
      if (sub === "list") return out(G.listModels(ws()), true);
      if (sub === "diff") {
        if (!name || !other) throw new Error("Usage: kie genesis diff <old.json> <new.json>");
        const [a, b] = [name, other].map((f) => JSON.parse(readFileSync(insideWorkspace(ws(), resolve(f)), "utf8")));
        return out(G.diffModels(a, b), true);
      }
      const c = G.loadModel(ws(), name);
      if (sub === "check") return out(`${c.model.name} v${c.model.version} is valid (${c.mechanics.length} mechanics, hash ${c.hash}).`);
      if (sub === "run") { const r = G.run(c, { seed: values.seed ? +values.seed : 1, ticks: values.ticks ? +values.ticks : 120, params: values.params ? JSON.parse(values.params) : {} }); return out(values.json ? r : { ...r, series: `${r.series.length} samples` }, true); }
      if (sub === "test") { const r = G.runTests(c); out(values.json ? r : `${r.model} v${r.version}: ${r.passed} passed, ${r.failed} failed${r.results.filter((x) => !x.ok).map((x) => `\n  FAIL ${x.name}: ${x.failures.join("; ")}`).join("")}`, values.json); if (r.failed) process.exitCode = 1; return; }
      if (sub === "docs") return out(G.renderDocs(c));
      if (sub === "deps") return out(G.dependencies(c), true);
      throw new Error("Usage: kie genesis list | check|run|test|docs|deps <model> | diff <a.json> <b.json>");
    }
    case "map": {
      const [G, C] = await Promise.all([import("../src/genesis/genesis.mjs"), import("../src/cartographer/cartographer.mjs")]);
      const { values, positionals } = opts(rest, { "max-states": { type: "string" }, "max-depth": { type: "string" }, "step-ticks": { type: "string" }, "max-seconds": { type: "string" }, seed: { type: "string" }, params: { type: "string" }, quantum: { type: "string" } });
      const num = (k) => (values[k] !== undefined ? +values[k] : undefined);
      const r = C.explore(G.loadModel(ws(), positionals[0]), { max_states: num("max-states"), max_depth: num("max-depth"), step_ticks: num("step-ticks"), max_seconds: num("max-seconds"), seed: num("seed"), params: values.params ? JSON.parse(values.params) : {}, quantum: values.quantum ? JSON.parse(values.quantum) : {} });
      return values.json ? out(r, true) : out(C.renderMap(r));
    }
    case "multiverse": {
      const [G, M] = await Promise.all([import("../src/genesis/genesis.mjs"), import("../src/multiverse/multiverse.mjs")]);
      const { values, positionals } = opts(rest, { sweep: { type: "string" }, seeds: { type: "string" }, policies: { type: "string" }, ticks: { type: "string" }, workers: { type: "string" }, clusters: { type: "string" }, "max-scenarios": { type: "string" } });
      const model = G.loadModel(ws(), positionals[0]).model;
      const r = await M.runMultiverse(model, { sweep: values.sweep ? JSON.parse(values.sweep) : {}, seeds: values.seeds ? values.seeds.split(",").map(Number) : undefined, policies: values.policies ? values.policies.split(",") : undefined, ticks: values.ticks ? +values.ticks : undefined, workers: values.workers ? +values.workers : 1, clusters: values.clusters ? +values.clusters : undefined, max_scenarios: values["max-scenarios"] ? +values["max-scenarios"] : undefined });
      return values.json ? out(r, true) : out(M.renderMultiverse(r));
    }
    case "adaptive": {
      const K = await import("../src/adaptive/kernel.mjs");
      const { values, positionals } = opts(rest, { districts: { type: "string" }, households: { type: "string" }, ticks: { type: "string" }, seeds: { type: "string" }, compare: { type: "boolean" }, coarse: { type: "boolean" }, people: { type: "string" } });
      const cfg = {};
      if (values.districts) cfg.districts = Math.min(+values.districts, 4096);
      if (values.households) cfg.households = Math.min(+values.households, 5000);
      if (values.coarse) cfg.cohort_edges = K.COARSE_EDGES;
      const ticks = values.ticks ? Math.min(+values.ticks, 100000) : undefined;
      if (positionals[0] === "scale") return out(K.scaleBenchmark({ people: values.people ? values.people.split(",").map(Number).filter((n) => n > 0 && n <= 5_000_000) : undefined, households: cfg.households, ticks }), true);
      if (positionals[0] !== "bench") throw new Error("Usage: kie adaptive bench [--districts N] [--households N] [--ticks N] [--seeds 1,2,3] [--compare] [--coarse] | kie adaptive scale [--people 1000,10000] [--households N] [--ticks N]");
      return out(await K.benchmark(cfg, { ticks, seeds: values.seeds ? values.seeds.split(",").map(Number).slice(0, 64) : undefined, compare: !!values.compare }), true);
    }
    case "forge": {
      const F = await import("../src/forge/forge.mjs");
      const { values, positionals } = opts(rest, { sizes: { type: "string" }, reps: { type: "string" }, seed: { type: "string" } });
      if (positionals[0] === "list") return out(Object.fromEntries(Object.entries(F.EXPERIMENTS).map(([k, x]) => [k, { doc: x.doc, implementations: Object.keys(x.impls), sizes: x.sizes }])), true);
      if (positionals[0] !== "run") throw new Error("Usage: kie forge list | run <experiment> [--sizes a,b] [--reps N]");
      const r = F.runForge(positionals[1], { sizes: values.sizes ? values.sizes.split(",").map(Number) : undefined, reps: values.reps ? +values.reps : undefined, seed: values.seed ? +values.seed : 1, workspace: ws() });
      if (!r.correct) process.exitCode = 1;
      return values.json ? out(r, true) : out(`${F.renderForge(r)}\nReport: ${r.file}`);
    }
    case "zerocopy": {
      if (rest[0] === "gdext") {
        const { runGdextSync } = await import("../src/zerocopy/gdext.mjs");
        const { values } = opts(rest.slice(1), { entities: { type: "string" }, frames: { type: "string" }, seed: { type: "string" }, awake: { type: "string" }, sanitize: { type: "boolean" } });
        const r = runGdextSync({
          entities: values.entities ? values.entities.split(",").map(Number) : undefined,
          frames: values.frames ? +values.frames : undefined,
          seed: values.seed ? +values.seed : 1,
          awakePct: values.awake ? +values.awake : 10,
          sanitize: !!values.sanitize,
        });
        if (!r.ok) process.exitCode = 1;
        return out(r, true);
      }
      const { runZeroCopy } = await import("../src/zerocopy/zerocopy.mjs");
      const { values } = opts(rest, { entities: { type: "string" }, tsan: { type: "boolean" } });
      const r = runZeroCopy({ entities: values.entities ? +values.entities : 1_000_000, sanitize: !!values.tsan });
      if (!r.ok) process.exitCode = 1;
      return out(r, true);
    }
    case "hardware": {
      const H = await import("../src/hardware/genome.mjs");
      const { values } = opts(rest, { quick: { type: "boolean" }, save: { type: "boolean" } });
      const p = await H.measure({ quick: !!values.quick });
      const budgets = H.loadBudgets(ws());
      const r = { profile: p, budgets: budgets ? H.checkBudgets(p, budgets) : "no .kie/budgets.json" };
      if (values.save) r.saved = H.saveProfile(ws(), p);
      return out(r, true);
    }
    case "impact": {
      const { impact, renderImpact } = await import("../src/oracle/oracle.mjs");
      const { values, positionals } = opts(rest, { base: { type: "string" }, depth: { type: "string" } });
      const r = impact(ws(), { files: positionals.length ? positionals : null, base: values.base ?? null, depth: values.depth ? +values.depth : 2 });
      return values.json ? out(r, true) : out(renderImpact(r));
    }
    case "spectre": {
      const { spectre, renderSpectre } = await import("../src/spectre/spectre.mjs");
      const { values, positionals } = opts(rest, {});
      const r = spectre(ws(), { scene: positionals[0] ?? null });
      if (values.json) out(r, true);
      else out(renderSpectre(r));
      if (r.errors) process.exitCode = 1;
      return;
    }
    case "assets": {
      const { classify, defaultIndexPath, writeIndex, renderIndex } = await import("../src/assets/classify.mjs");
      const { values, positionals } = opts(rest, { out: { type: "string" }, "no-write": { type: "boolean" } });
      if (positionals[0] !== "classify") throw new Error("Usage: kie assets classify [folder] [--out FILE] [--no-write] [--json]");
      const dir = positionals[1] ?? ws();
      const ix = classify(dir);
      const file = values["no-write"] ? null : writeIndex(ix, values.out ?? defaultIndexPath(dir));
      return values.json ? out({ index_file: file, summary: ix.summary }, true) : out(renderIndex(ix, file));
    }
    case "singularity": {
      const { singularity, renderSingularity } = await import("../src/singularity/singularity.mjs");
      const { values } = opts(rest, { limit: { type: "string" }, sources: { type: "string" }, "budget-ms": { type: "string" } });
      const r = singularity(ws(), { limit: Number(values.limit ?? 10), budgetMs: Number(values["budget-ms"] ?? 20000), sources: values.sources ? values.sources.split(",") : undefined });
      return values.json ? out(r, true) : out(renderSingularity(r));
    }
    case "compute": {
      const { compute, renderCompute } = await import("../src/compute/compute.mjs");
      const { readFileSync } = await import("node:fs");
      const { values, positionals } = opts(rest, { workers: { type: "string" }, "timeout-ms": { type: "string" }, retries: { type: "string" } });
      let jobs;
      if (positionals[0] === "run" && positionals[1]) jobs = JSON.parse(readFileSync(positionals[1], "utf8"));
      else if (positionals[0] === "map") {
        // kie compute map <command words> :: <item> <item> ...   -> one job per item
        const cut = positionals.indexOf("::");
        if (cut < 2 || cut === positionals.length - 1) throw new Error("Usage: kie compute map <command words> :: <item> [<item> ...]");
        const base = positionals.slice(1, cut);
        jobs = positionals.slice(cut + 1).map((item) => ({ id: item, args: [...base, item] }));
      } else throw new Error("Usage: kie compute run <jobs.json> | kie compute map <command words> :: <items...>  [--workers N] [--timeout-ms N] [--retries N]");
      const r = await compute(jobs, { workers: values.workers ? Number(values.workers) : undefined, timeoutMs: Number(values["timeout-ms"] ?? 120000), retries: Number(values.retries ?? 0) });
      if (values.json) out(r, true);
      else out(renderCompute(r));
      if (r.ok !== r.jobs) process.exitCode = 1;
      return;
    }
    case "connect": {
      const C = await import("../src/connect/connect.mjs");
      const s = { type: "string" }, b = { type: "boolean" };
      const { values: v } = opts(rest, { sim: s, step: s, force: b, check: b, list: b, ticks: s });
      const log = v.json ? () => {} : (l) => process.stderr.write(l + "\n");
      if (v.list) { const S = await import("../src/connect/scan.mjs"); const p = findProject(ws()); if (!p) throw new Error("No Godot project here."); return out(S.findCandidates(S.readProject(p)), true); }
      const ticks = v.ticks ? Number(v.ticks) : 240;
      if (!Number.isInteger(ticks) || ticks < 8) throw new Error("--ticks must be a whole number of at least 8");
      const r = v.check ? { connected: true, already: true, check: await C.checkConnection(ws(), { ticks, log }) } : await C.connect(ws(), { sim: v.sim, step: v.step, force: v.force, ticks, log });
      out(v.json ? r : C.renderConnect(r), v.json);
      if (!r.connected || r.check?.ok === false) process.exitCode = 1;
      return;
    }
    case "model": {
      const M = await import("../src/model/model.mjs");
      const s = { type: "string" };
      const { values: v, positionals: [sub, file] } = opts(rest, { params: s, out: s, "blend-out": s, "allow-problems": { type: "boolean" } });
      if (sub === "list") return out(M.listRecipes(ws()), true);
      if (!file || !["check", "build", "look"].includes(sub)) throw new Error("Usage: kie model check|build <recipe.json> [--params JSON] [--out res://x.glb] [--blend-out F] | look <file> | list");
      let params = {};
      if (v.params) try { params = JSON.parse(v.params); } catch { throw new Error(`--params must be JSON, e.g. --params '{"height":8}'`); }
      const r = sub === "check" ? await M.checkModel(ws(), { file, params }) : sub === "build" ? await M.buildModel(ws(), { file, params, target: v.out, save_blend: v["blend-out"] ?? null, allow_problems: v["allow-problems"] }) : await M.look(ws(), file);
      out(v.json ? r : M.renderModel(r), v.json);
      if (r.errors) process.exitCode = 1;
      return;
    }
    case "story":
    case "causes":
    case "futures":
    case "balance":
    case "xray":
    case "report":
      return labCmd(cmd, rest, ws);
    case "health": {
      const { health, renderHealth } = await import("../src/immune/immune.mjs");
      const { values } = opts(rest, {});
      const h = health(ws());
      if (values.json) out(h, true);
      else out(renderHealth(h));
      if (h.errors) process.exitCode = 1;
      return;
    }
    case "proof":
    case "nemesis": {
      const P = await import("../src/proof/proof.mjs");
      const { values, positionals } = opts(rest, { cases: { type: "string" }, seed: { type: "string" } });
      const root = ws();
      const spec = cmd === "proof" ? P.loadSpec(root, positionals[0] ?? "") : P.nemesisSpec(positionals[0] ? P.loadSpec(root, positionals[0]) : {});
      if (values.cases) spec.cases = +values.cases;
      if (values.seed) spec.seed = +values.seed;
      return out(await P.runProof(root, spec, { log: (l) => process.stderr.write(l + "\n") }), true);
    }
    case "chronos": {
      const C = await import("../src/chronos/chronos.mjs");
      const { values, positionals } = opts(rest, { seed: { type: "string" }, params: { type: "string" }, ticks: { type: "string" }, every: { type: "string" }, at: { type: "string" }, break: { type: "string" }, "max-mb": { type: "string" }, change: { type: "string" }, event: { type: "string" }, "verify-seeds": { type: "string" } });
      const [sub, ...args] = positionals;
      const root = ws();
      const num = (v, d) => (v === undefined ? d : Number(v));
      const params = values.params ? JSON.parse(values.params) : {};
      if (sub === "record") return out(summarizeTimeline(await C.record(root, { seed: num(values.seed, 1), params, ticks: num(values.ticks, 360), every: num(values.every, 30), breakpoint: values.break ?? null, max_bytes: values["max-mb"] ? +values["max-mb"] * 1048576 : undefined })), true);
      if (sub === "branch") return out(summarizeTimeline(await C.branch(root, args[0], { at: num(values.at, 0), params, seed: values.seed ? +values.seed : null, ticks: values.ticks ? +values.ticks : null, breakpoint: values.break ?? null })), true);
      if (sub === "compare") return out({ ...C.compare(root, args[0], args[1]), rows: undefined }, true);
      if (sub === "diverge") return out(await C.firstDivergentTick(root, args[0], args[1]), true);
      if (sub === "inspect") return out(await C.inspect(root, args[0], num(args[1], 0)), true);
      if (sub === "investigate") {
        const I = await import("../src/chronos/investigate.mjs");
        if (!values.break || !values.change) throw new Error('Usage: kie chronos investigate --break "crises > 0" --change \'{"drought_chance":0}\' [--seed N] [--params JSON] [--ticks N] [--every N] [--verify-seeds 11,12] [--event type]');
        const r = await I.investigate(root, { seed: num(values.seed, 1), params, ticks: num(values.ticks, 1200), every: num(values.every, 30), condition: values.break, change: JSON.parse(values.change), event: values.event ?? null, verify_seeds: values["verify-seeds"] ? values["verify-seeds"].split(",").map(Number) : [] });
        return values.json ? out(r, true) : out(I.renderInvestigation(r));
      }
      if (sub === "list") return out(C.listTimelines(root), true);
      if (sub === "rm") return out(C.removeTimeline(root, args[0]), true);
      throw new Error("Usage: kie chronos record|branch <id> --at T|compare <a> <b>|diverge <a> <b>|inspect <id> <tick>|list|rm <id>");
    }
    case "twin": {
      const W = await import("../src/twin/twin.mjs");
      const { values, positionals } = opts(rest, { at: { type: "string" }, ticks: { type: "string" }, seed: { type: "string", multiple: true }, param: { type: "string", multiple: true } });
      const params = {};
      for (const kv of values.param ?? []) {
        const [k, v] = kv.split("=");
        params[k] = v === "true" ? true : v === "false" ? false : Number.isNaN(Number(v)) ? v : Number(v);
      }
      const seeds = (values.seed ?? ["1"]).map(Number);
      if (positionals[0] === "snapshot") return out(await W.createSnapshot(ws(), { at: Number(values.at), seed: seeds[0], params }), true);
      if (positionals[0] === "run") {
        const r = await W.runFromSnapshot(ws(), { snapshot: resolve(positionals[1]), ticks: Number(values.ticks ?? 360), seeds, params });
        return out({ ok: r.ok, runs: r.runs, groups: r.groups.map((g) => ({ params: g.params, metrics: g.metrics })), result_file: r.result_file }, true);
      }
      throw new Error("Usage: kie twin snapshot --at N | twin run <snapshot> --ticks N");
    }
    case "lab": {
      const L = await import("../src/lab/lab.mjs");
      const [sub, name] = opts(rest, {}).positionals;
      if (sub === "list") return out(L.listExperiments(ws()), true);
      if (sub === "run") {
        const r = await L.runExperiment(ws(), name, { log: (m) => process.stderr.write(m + "\n") });
        if (peek.json) return out(r, true);
        out(L.renderReport(r));
        return out(`Report: ${r.report_dir}`);
      }
      throw new Error("Usage: kie lab list | lab run <experiment>");
    }
    case "doctor": {
      const { doctor } = await import("../src/ops/doctor.mjs");
      const r = doctor(ws());
      if (peek.json) out(r, true);
      else for (const c of r.checks) out(`${c.ok ? "ok     " : "MISSING"} ${c.name}: ${c.detail}${c.ok ? "" : `  -> ${c.fix}`}`);
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case "backup": {
      const { backup, listBackups, restore } = await import("../src/ops/backup.mjs");
      const { values, positionals } = opts(rest, { dest: { type: "string" } });
      if (positionals[0] === "list") return out(listBackups(values.dest ? { dest: values.dest } : {}), true);
      if (positionals[0] === "restore") return out(restore(resolve(positionals[1]), positionals[2]), true);
      return out(backup(ws(), values.dest ? { dest: resolve(values.dest) } : {}), true);
    }
    case "licenses": {
      const { auditLicenses } = await import("../src/ops/licenses.mjs");
      const r = auditLicenses(ws());
      if (peek.json) return out(r, true);
      out(`Project license: ${r.project_license}`);
      for (const c of r.components) out(`${c.license.padEnd(12)} ${c.path}${c.file ? "" : "  (no license file)"}`);
      out(r.needs_review.length ? `${r.needs_review.length} component(s) need a person's review before shipping.` : "Nothing flagged.");
      out(r.note);
      return;
    }
    case "mcp":
      return serveMcp({ name: "kie", version: VERSION, instructions: MCP_INSTRUCTIONS, tools: mcpTools(), workspace: ws() });
    default:
      throw new Error(`Unknown command ${cmd}. Run kie help.`);
  }
}

// Story, Cause Finder, Parallel Futures, Balance Hunter, Economy X-ray.
async function labCmd(cmd, rest, ws) {
  const s = { type: "string" };
  const { values: v, positionals } = opts(rest, { break: s, fail: s, seed: s, seeds: s, params: s, ticks: s, every: s, at: s, levers: s, only: s, levels: s, options: s, repeats: s, timeline: s, horizon: s, top: s, jobs: s, "verify-seeds": s, resource: s, title: s });
  const root = ws();
  const num = (k) => {
    if (v[k] === undefined) return undefined;
    const n = Number(v[k]);
    if (!Number.isFinite(n)) throw new Error(`--${k} must be a number`);
    return n;
  };
  const json = (k) => {
    if (v[k] === undefined) return undefined;
    try { return JSON.parse(v[k]); } catch { throw new Error(`--${k} must be JSON, e.g. --${k} '{"tax_rate":0.1}'`); }
  };
  const list = (k) => v[k]?.split(",").map((x) => x.trim()).filter(Boolean);
  const nums = (k) => list(k)?.map(Number);
  const log = v.json ? () => {} : (l) => process.stderr.write(l + "\n");
  const causeOpts = { condition: v.break, seed: num("seed"), params: json("params"), ticks: num("ticks"), every: num("every"), at: num("at"), levers: list("levers"), horizon: num("horizon"), top: num("top"), verify_seeds: nums("verify-seeds"), jobs: num("jobs"), log };
  if (cmd === "story") {
    const S = await import("../src/report/story.mjs");
    const r = await S.tellStory(root, { ...causeOpts, repeats: num("repeats"), options: json("options"), title: v.title });
    return v.json ? out(r, true) : out(S.renderStory(r));
  }
  if (cmd === "causes") {
    const C = await import("../src/causes/causes.mjs");
    const r = await C.findCauses(root, causeOpts);
    return v.json ? out(r, true) : out(C.renderCauses(r));
  }
  if (cmd === "futures") {
    const F = await import("../src/futures/futures.mjs");
    const r = await F.runFutures(root, { options: json("options"), at: num("at"), ticks: num("ticks"), repeats: num("repeats"), seed: num("seed"), params: json("params"), timeline: v.timeline, failure: v.fail, jobs: num("jobs"), log });
    return v.json ? out(r, true) : out(F.renderFutures(r));
  }
  if (cmd === "balance") {
    const B = await import("../src/balance/balance.mjs");
    const r = await B.huntBalance(root, { seeds: nums("seeds"), ticks: num("ticks"), levels: num("levels"), only: list("only"), params: json("params"), failure: v.fail, jobs: num("jobs"), log });
    return v.json ? out(r, true) : out(B.renderBalance(r));
  }
  if (!positionals[0]) throw new Error(`Usage: kie ${cmd} <trace.jsonl> (traces are in .kie/sim/world after a run with "world")`);
  const t = await (await import("../src/world/trace.mjs")).loadTraceStream(positionals[0]);
  const X = await import("../src/xray/xray.mjs");
  const x = X.xray(t, { resource: v.resource ?? null });
  if (cmd === "xray") return v.json ? out(x, true) : out(X.renderXray(x));
  const { writeReport } = await import("../src/report/story.mjs");
  return out(`REPORT: ${writeReport(root, positionals[0].split(/[\\/]/).pop().replace(/\.jsonl$/, ""), { title: v.title ?? "Recorded run", trace: t, xray: x })}`);
}

async function blenderCmd(rest, ws) {
  const b = await import("../src/blender/blender.mjs");
  const { values, positionals } = opts(rest, { objects: { type: "string" }, "max-tris": { type: "string" }, force: { type: "boolean" }, link: { type: "string" }, minutes: { type: "string" }, blend: { type: "string" }, save: { type: "boolean" }, format: { type: "string" }, seed: { type: "string" }, out: { type: "string" }, "blend-out": { type: "string" }, selftest: { type: "boolean" }, summary: { type: "boolean" }, "trust-scripts": { type: "boolean" }, resolution: { type: "string" }, samples: { type: "string" }, channels: { type: "string" }, uv: { type: "string" } });
  const [sub, a, c] = positionals;
  const objects = values.objects ? values.objects.split(",") : undefined;
  switch (sub) {
    case "status":
    case undefined:
      return out(await b.status(ws(), { selftest: values.selftest }), true);
    case "discover":
      return out(b.discoverBlender(), true);
    case "bake": {
      const r = await b.bake(ws(), resolve(a), { objects, ...(values.resolution ? { resolution: Number(values.resolution) } : {}), ...(values.samples ? { samples: Number(values.samples) } : {}), ...(values.channels ? { channels: values.channels.split(",") } : {}), ...(values.uv ? { uv: values.uv } : {}), ...(values.force ? { force: true } : {}) });
      out(r, true);
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case "use":
      return out(b.useBlender(a), true);
    case "info":
      return out(await b.info(ws(), resolve(a), { summary: values.summary }), true);
    case "lint": {
      const r = await b.lint(ws(), resolve(a), { max_tris_object: values["max-tris"] ? Number(values["max-tris"]) : undefined });
      if (values.json) out(r, true);
      else {
        for (const i of r.issues) out(`${i.severity.padEnd(7)} ${i.code}${i.object ? "  " + i.object : ""}  ${i.message}`);
        out(`${r.totals.objects} objects, ${r.totals.tris_evaluated ?? r.totals.tris} triangles: ${r.counts.error ?? 0} errors, ${r.counts.warning ?? 0} warnings.`);
      }
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case "export":
      return out(await b.exportGltf(ws(), resolve(a), c, { objects, format: values.format }), true);
    case "link":
      return out(b.addLink(ws(), resolve(a), c, { objects, format: values.format }), true);
    case "links":
      return out(b.listLinks(ws()), true);
    case "unlink":
      return out(b.removeLink(ws(), a), true);
    case "sync": {
      const r = await b.sync(ws(), { force: values.force });
      out(r, true);
      process.exitCode = r.failed ? 1 : 0;
      return;
    }
    case "open":
      return out(b.openInBlender(ws(), resolve(a), { link_to: values.link, trust_scripts: values["trust-scripts"] }), true);
    case "allow-scripts":
      return out(b.allowScripts(ws(), values.minutes ?? 30), true);
    case "analyze":
      return out(await b.runOp("analyze", {}, { blend: b.checkSource(ws(), resolve(a)) }), true);
    case "materials":
      return out(await b.runOp("materials", {}, { blend: b.checkSource(ws(), resolve(a)) }), true);
    case "procgen":
      return out(await b.procgen(ws(), { generator: a, seed: Number(values.seed ?? 0), target: values.out, save_blend: values["blend-out"] }), true);
    case "run":
      return out(await b.runScript(ws(), { code: readFileSync(resolve(a), "utf8"), blend: values.blend ? resolve(values.blend) : null, save: values.save, name: a }), true);
    default:
      throw new Error("Usage: kie blender status|discover|use|info|lint|export|bake|link|links|unlink|sync|open|allow-scripts|run|analyze|materials|procgen");
  }
}

async function assetCmd(rest, ws) {
  const A = await import("../src/blender/assets.mjs");
  const { values, positionals } = opts(rest, { force: { type: "boolean" }, all: { type: "boolean" }, category: { type: "string" }, collision: { type: "string" }, lods: { type: "string" }, bake: { type: "string" } });
  const [sub, a, c, d] = positionals;
  switch (sub) {
    case "add":
      return out(A.addAsset(ws(), { id: a, source: c, target: d, ...(values.category ? { category: values.category } : {}), ...(values.collision ? { collision: { mode: values.collision } } : {}), ...(values.lods ? { lods: { levels: values.lods.split(",").map((r) => ({ ratio: Number(r) })) } } : {}), ...(values.bake ? { bake: { resolution: Number(values.bake) } } : {}) }), true);
    case "status":
    case undefined:
      return out(A.assetStatus(ws()), true);
    case "build": {
      const r = await A.buildAll(ws(), { id: a, force: values.force });
      out(r, true);
      process.exitCode = r.failed ? 1 : 0;
      return;
    }
    case "history":
      return out(A.assetHistory(ws(), a), true);
    case "clean":
      return out(A.cleanAsset(ws(), a, { all: values.all }), true);
    case "prune":
      return out(A.pruneAssets(ws()), true);
    case "validate": {
      const { validateGltf } = await import("../src/blender/gltf.mjs");
      const r = validateGltf(resolve(a));
      out(r, true);
      process.exitCode = r.valid ? 0 : 1;
      return;
    }
    case "imported":
      return out(A.importStatus(ws(), a), true);
    default:
      throw new Error("Usage: kie asset add|status|build|history|clean|prune|validate|imported");
  }
}

function skillCmd(rest, ws) {
  const { values, positionals } = opts(rest, { trust: { type: "boolean" }, force: { type: "boolean" }, out: { type: "string" } });
  const [sub, a, b] = positionals;
  switch (sub) {
    case "list":
      return out(skills.listSkills(ws()), true);
    case "search":
      return out(skills.suggestSkills(ws(), positionals.slice(1).join(" "), [], 10), true);
    case "info":
      return out(skills.listSkills(ws()).find((s) => s.name === a) ?? `No skill ${a}`, true);
    case "load":
      return out(skills.loadSkill(ws(), a, b ?? null));
    case "install":
      return out(skills.installSkill(resolve(a), { trust: values.trust, force: values.force }), true);
    case "remove":
      return out(skills.removeSkill(a), true);
    case "new":
      return out({ created: skills.newSkill(resolve(a), b) }, true);
    case "validate":
    case "test": {
      const r = skills.testSkill(resolve(a), ws());
      out(r, true);
      process.exitCode = r.valid && (sub === "validate" || r.passed) ? 0 : 1;
      return;
    }
    case "pack":
      return out(skills.packSkill(resolve(a), resolve(values.out ?? ".")), true);
    case "enable":
    case "disable":
      return out(skills.setSkillEnabled(ws(), a, sub === "enable"), true);
    default:
      throw new Error("Usage: kie skill list|search|info|load|install|remove|new|validate|test|pack|enable|disable");
  }
}

const MCP_INSTRUCTIONS = `KIE (Kagin Engine) tools for this game project.
Prefer these over reading whole folders: kie_context compiles a small, ranked context pack for a task (with reasons), kie_context_expand gives more detail for one of its files, kie_architecture maps the modules; kie_search ranks files; kie_knowledge_search returns project decisions and conventions (STALE entries need re-checking).
For 3D models: model_check builds a recipe, measures it and shows you the picture; model_build exports it; blender_look shows any .blend or .glb. Load the skill blender-model-studio first.
godot_* tools act on the running KIE editor (scene tree, nodes, resources, run/stop, errors, performance). Destructive actions may wait for the person's approval in the editor.
kie_rules_check runs the project's Engineering Constitution; run it before you finish. kie_sim_run runs headless simulation scenarios and returns aggregated metrics.
When a simulation fails or a balance question comes up: kie_causes (why, and what would have prevented it), kie_futures (compare choices), kie_balance (weak rules), kie_xray (resource flows), kie_story (a page for the person). They need a connected game (.kie/twin.json): kie_connect does that.
kie_skill_search / kie_skill_load load specialised procedures only when they help.
blender_* tools read, check and export .blend files through a separate Blender process (scene info, poly counts, asset lint, glTF export, links that re-export on save). blender_run_script is denied unless the person allowed it. asset_* tools compile assets listed in .kie/assets.json (analysis, collision, LODs, validation, budgets).`;

function mcpTools() {
  const ctx = { cwd: process.cwd() };
  const root = () => resolve(findWorkspace(ctx.cwd) ?? ctx.cwd);
  let prepCache = null;
  const prepFor = (r) => {
    const index = loadIndex(r) ?? buildIndex(r).index;
    if (!prepCache || prepCache.index !== index) prepCache = { index, prep: prepare(index) };
    return prepCache.prep;
  };
  const tool = (name, description, properties, required, handler) => ({ name, description, inputSchema: { type: "object", properties, required, additionalProperties: false }, handler });
  const S = { type: "string" };
  const N = { type: "integer" };
  return [
    ...engineToolDefs(ctx),
    ...blenderToolDefs(root),
    tool("kie_context", "Compile a ranked, budgeted context pack for a task: relevant files, symbol excerpts, rules and the reason each is included. Pass session to skip what this session already received.", { task: S, budget: { ...N, description: "Token budget, default 8000" }, session: S, paths_only: { type: "boolean" } }, ["task"], ({ task, budget, session, paths_only }) => {
      const pack = compileContext(root(), task, { budget: budget ?? 8000, session });
      return renderPack(pack, { withContent: !paths_only });
    }),
    tool("kie_context_expand", "More detail for one file from a context pack. level 2: the span of `symbol` or `lines` (or an outline); 3: the whole file if it fits, plus its imports, importers and tests; 4: also recent commits, files that change with it and project memory.", { path: S, symbol: S, lines: { type: "array", items: N, description: "[from, to]" }, level: N, budget: N }, ["path"], (a) => expandContext(root(), { path: a.path, symbol: a.symbol, lines: a.lines, level: a.level ?? 2, budget: Math.min(a.budget ?? 4000, 20000) }, { prep: prepFor(root()) }).content),
    tool("kie_architecture", "Level 0 map of the project: modules, sizes, languages and which modules depend on which. Cheap; read it before asking for code in an unfamiliar project.", { budget: N }, [], ({ budget }) => architectureMap(prepFor(root()), { budget: Math.min(budget ?? 1200, 6000) }).content),
    tool("kie_search", "Rank project files for a query (BM25 over paths, symbols and text).", { query: S, limit: N }, ["query"], ({ query, limit }) => search(prepFor(root()), query, { limit: limit ?? 15 }).map((r) => ({ path: r.path, score: +r.score.toFixed(2), symbols: r.symbols.slice(0, 5), terms: r.terms.slice(0, 6) }))),
    tool("kie_knowledge_search", "Search project memory: architecture, decisions, rules, mechanics, failed approaches, procedures, episodes. Entries whose linked files changed are marked STALE; agent-written decisions are marked proposed until a person confirms them.", { query: S, kind: S, layer: S, limit: N }, ["query"], ({ query, kind, layer, limit }) => searchKnowledge(root(), query, { kind, layer, limit: limit ?? 8 })),
    tool("kie_knowledge_add", `Record a durable project fact, linked to the files it describes. kind: ${KINDS.join(", ")}. Architecture, rule, decision and design entries you add stay "proposed" until a person confirms them.`, { kind: S, title: S, body: S, files: { type: "array", items: S }, supersedes: S, evidence: { type: "array", items: S } }, ["kind", "title", "body"], (a) => addKnowledge(root(), { kind: a.kind, title: a.title, body: a.body, files: a.files ?? [], supersedes: a.supersedes, evidence: a.evidence ?? [], author: "agent" })),
    tool("kie_debug_pack", "Semantic Debugger: a compact diagnostic pack from Godot log text and/or a simulation result: deduplicated errors with location, enclosing symbol and source excerpt, failed checks, first determinism divergence, regressions, recent changes to the files involved and related project memory. Prefer this over pasting raw logs.", { log_text: S, log_file: S, sim: S, budget: N }, [], ({ log_text, log_file, sim, budget }) => {
      const r = root();
      const log = (log_text ?? "").slice(0, 2_000_000) + (log_file ? "\n" + readFileSync(insideWorkspace(r, log_file), "utf8").slice(0, 2_000_000) : "");
      const pack = diagnosticPack(r, { log, sim: sim ? loadSimResult(r, sim) : null, budget: budget ?? 3000 });
      return { text: pack.text, tokens_estimated: pack.tokens_estimated, stats: pack.stats, files: pack.files };
    }),
    tool("kie_memory_for_task", "Project memory relevant to a task: failed approaches on the same files plus matching decisions and conventions.", { task: S, files: { type: "array", items: S } }, ["task"], ({ task, files }) => memoryForTask(root(), task, files ?? [])),
    tool("kie_rules_check", "Check the project's Engineering Constitution. changed=true checks only files changed against HEAD (or base).", { changed: { type: "boolean" }, base: S }, [], ({ changed, base }) => checkRules(root(), { changed: changed ?? true, base })),
    tool("kie_rules_describe", "List the project's rules, including prose-only rules.", {}, [], () => describeRules(root()) || "No rules defined."),
    tool("kie_skill_search", "Find skills (specialised procedures) relevant to a task. Cheap: returns names and reasons only.", { task: S, files: { type: "array", items: S } }, ["task"], ({ task, files }) => skills.suggestSkills(root(), task, files ?? [], 5)),
    tool("kie_skill_load", "Load a skill's instructions, or one of its resources.", { name: S, resource: S }, ["name"], ({ name, resource }) => skills.loadSkill(root(), name, resource ?? null)),
    tool("kie_sim_list", "List simulation scenarios in .kie/scenarios.", {}, [], () => listScenarios(root())),
    tool("kie_sim_run", "Run a simulation scenario headless (seeds x parameter grid), with determinism and assertion checks. Returns aggregated metrics, not raw logs.", { scenario: S, jobs: N }, ["scenario"], async ({ scenario, jobs }) => {
      const r = await runScenario(root(), scenario, { jobs });
      return { ...r, groups: r.groups.map((g) => ({ ...g, errors: g.errors.slice(0, 5) })) };
    }),
    tool("kie_world", "Query a simulation world trace (from a scenario run with \"world\"): op = summary | events | series | entity | flows | anomalies | outliers. Answers are labelled recorded / measured / statistical.", { trace: S, op: S, type: S, entity: S, name: S, field: S, from: N, to: N, bucket: N, at: N, limit: N }, ["trace", "op"], async (a) => {
      const T = await import("../src/world/trace.mjs");
      const t = await T.loadTraceStream(insideWorkspace(root(), a.trace));
      const range = { from: a.from ?? -Infinity, to: a.to ?? Infinity };
      switch (a.op) {
        case "summary": return T.summary(t);
        case "events": return T.events(t, { type: a.type, entity: a.entity, ...range, limit: a.limit ?? 30 });
        case "series": return T.series(t, a.name, { ...range, bucket: a.bucket ?? 30 });
        case "entity": return T.entityAt(t, a.entity, a.at ?? Infinity);
        case "flows": return T.flows(t, range);
        case "anomalies": return T.anomalies(t, a.name);
        case "outliers": return T.entityOutliers(t, a.field, { tick: a.at ?? null });
        default: throw new Error("op must be summary, events, series, entity, flows, anomalies or outliers");
      }
    }),
    tool("kie_why", "Explain an event or a series change from RECORDED causal links in a world trace (event id, or type+entity for the latest match; or series+from/to). Correlations are reported separately as statistical, never as causes.", { trace: S, event_id: N, type: S, entity: S, series: S, from: N, to: N }, ["trace"], async (a) => {
      const T = await import("../src/world/trace.mjs");
      const C = await import("../src/world/causality.mjs");
      const t = await T.loadTraceStream(insideWorkspace(root(), a.trace));
      if (a.series) return C.whySeries(t, a.series, { from: a.from, to: a.to });
      const r = C.why(t, a.event_id ?? { type: a.type, entity: a.entity });
      return { ...r, nodes: undefined, edges: undefined };
    }),
    tool("kie_prepare", "Cortex: prepare a task locally without a model: task class, whether a local tool answers it (needs_model false), ranked context files with reasons, confidence and missing context, skills, related tests, applicable rules and Evolution's budget advice. Call first; it is cheap.", { task: S, budget: N }, ["task"], async (a) => (await import("../src/cortex/cortex.mjs")).prepareTask(root(), a.task, { budget: a.budget ?? null })),
    tool("kie_evolution", "Evolution: workflow advice from this project's history (context budget, skills, models already configured, testing) for a task class, with sample sizes; says insufficient data when there is too little evidence.", { class: S }, [], async (a) => (await import("../src/evolution/evolution.mjs")).recommend(root(), { class: a.class ?? "general" })),
    tool("kie_players", "Synthetic Players: run the project's deterministic player policies across seeds and report outcomes per policy and balance anomalies (dominant strategies, exploits, failures).", { policies: { type: "array", items: S }, seeds: { type: "array", items: N }, ticks: N, params: { type: "object" } }, [], async (a) => (await import("../src/players/players.mjs")).runPlayers(root(), { policies: a.policies ?? null, seeds: (a.seeds ?? [1, 2, 3, 4]).slice(0, 32), ticks: Math.min(a.ticks ?? 720, 100000), params: a.params ?? {} })),
    tool("kie_genesis", "Genesis declarative mechanics (.kie/genesis/<model>.json): op = list | check | run | test | docs | deps. run is deterministic per seed and ledgers every transfer; test runs generated cases (defaults, parameter bounds, declared scenarios) for invariants, conservation, determinism and expectations.", { op: S, model: S, seed: N, ticks: N, params: { type: "object" } }, ["op"], async (a) => {
      const G = await import("../src/genesis/genesis.mjs");
      if (a.op === "list") return G.listModels(root());
      const c = G.loadModel(root(), a.model);
      switch (a.op) {
        case "check": return { valid: true, name: c.model.name, version: c.model.version, hash: c.hash, mechanics: c.mechanics.map((m) => m.id) };
        case "run": { const r = G.run(c, { seed: a.seed ?? 1, ticks: Math.min(a.ticks ?? 120, 100000), params: a.params ?? {} }); return { ...r, series: r.series.filter((_, i) => i % Math.ceil(r.series.length / 20) === 0) }; }
        case "test": return G.runTests(c);
        case "docs": return G.renderDocs(c);
        case "deps": return G.dependencies(c);
        default: throw new Error("op must be list, check, run, test, docs or deps");
      }
    }),
    tool("kie_map", "Gameplay Cartographer: bounded breadth-first exploration of a Genesis model's states (wait or one player action per step). Reports goal reachability with the shortest action path, proven dead ends, invariant violations and actions/mechanics never reached. Truncated maps say so.", { model: S, max_states: N, max_depth: N, step_ticks: N, params: { type: "object" }, quantum: { type: "object" } }, ["model"], async (a) => {
      const [G, C] = await Promise.all([import("../src/genesis/genesis.mjs"), import("../src/cartographer/cartographer.mjs")]);
      return C.explore(G.loadModel(root(), a.model), { max_states: Math.min(a.max_states ?? 5000, 50000), max_depth: a.max_depth, step_ticks: a.step_ticks, params: a.params ?? {}, quantum: a.quantum ?? {}, max_seconds: 30 });
    }),
    tool("kie_multiverse", "Multiverse: run a grid of Genesis scenarios (sweep = { param: [values] | {from,to,steps} }, seeds, policies none/random/always:<action>) without model calls; returns outcome statistics, goal rates, parameter sensitivity, outcome clusters and anomalies.", { model: S, sweep: { type: "object" }, seeds: { type: "array", items: N }, policies: { type: "array", items: S }, ticks: N, workers: N }, ["model"], async (a) => {
      const [G, M] = await Promise.all([import("../src/genesis/genesis.mjs"), import("../src/multiverse/multiverse.mjs")]);
      return M.runMultiverse(G.loadModel(root(), a.model).model, { sweep: a.sweep ?? {}, seeds: (a.seeds ?? [1, 2, 3]).slice(0, 64), policies: a.policies ?? ["none"], ticks: Math.min(a.ticks ?? 240, 100000), workers: Math.min(a.workers ?? 2, 8), max_scenarios: 5000, max_seconds: 120 });
    }),
    tool("kie_forge", "Forge: compare alternative algorithm implementations (pathfinding, spatial, entity_update, allocation) on identical seeded inputs; returns median/p90 times, work counters, scaling exponents and correctness agreement. Timings describe this machine only.", { experiment: S, sizes: { type: "array", items: N }, reps: N }, ["experiment"], async (a) => (await import("../src/forge/forge.mjs")).runForge(a.experiment, { sizes: a.sizes?.slice(0, 6), reps: Math.min(a.reps ?? 5, 20), workspace: root() })),
    tool("kie_impact", "Oracle: change-impact analysis for the working-tree diff (or given files, or vs a base ref): touched and removed symbols, dependents (confirmed import edges vs heuristic name matches), related tests, applicable constitution rules, save-format risk, affected performance baselines, related memory.", { files: { type: "array", items: S }, base: S, depth: N }, [], async (a) => (await import("../src/oracle/oracle.mjs")).impact(root(), { files: a.files?.length ? a.files : null, base: a.base ?? null, depth: Math.min(a.depth ?? 2, 5) })),
    tool("kie_spectre", "Spectre: static checks of Godot .tscn scenes: missing resources, undefined sub-resources, duplicate or orphaned nodes, NaN/zero-scale/far-from-origin transforms, collision shapes without a shape, physics bodies without a shape. Read-only; findings are what the scene file shows, not what scripts add at run time. Omit scene to check every scene.", { scene: { ...S, description: "Scene path relative to the workspace or res://..., optional" } }, [], async ({ scene }) => (await import("../src/spectre/spectre.mjs")).spectre(root(), { scene: scene ?? null })),
    tool("kie_assets_classify", "Read-only asset index of a folder (default: the workspace): per asset kind, pack, name parts (subject, LOD, version), inferred tags, text references (path / name-only / none), exact duplicates, LOD-set problems, texture sizes and .glb triangle counts. Never renames, moves or edits an asset. Returns the summary, duplicate groups and LOD problems; pass query to list matching assets (substring of path or tag).", { folder: S, query: S }, [], async ({ folder, query }) => {
      const { classify } = await import("../src/assets/classify.mjs");
      const ix = classify(folder ?? root());
      const q = query?.toLowerCase();
      return { summary: ix.summary, duplicates: ix.duplicates.slice(0, 40), lod_issues: ix.lod_issues.slice(0, 40), assets: q ? ix.assets.filter((a) => a.path.toLowerCase().includes(q) || a.tags_inferred.includes(q)).slice(0, 80) : undefined };
    }),
    tool("kie_singularity", "Singularity: bounded improvement report. Runs the read-only analysers (health, spectre scene checks, asset index) and returns at most `limit` ranked proposals with evidence, basis (measured / static / heuristic) and a suggested action. Changes nothing; proposals need a person's decision or a reviewed task.", { limit: { ...N, description: "1-50, default 10" } }, [], async ({ limit }) => (await import("../src/singularity/singularity.mjs")).singularity(root(), { limit: limit ?? 10 })),
    tool("kie_health", "Immune System: deterministic project health report (constitution, import cycles, missing resources, stale or unreviewed memory, config consistency, latest simulation regressions/determinism/failed checks, property failures). Read-only.", {}, [], async () => (await import("../src/immune/immune.mjs")).health(root())),
    tool("kie_proof", "Property-based testing and seeded fuzzing of the project's simulation (Digital Twin adapter needed). spec = name of .kie/proof/<spec>.json, or nemesis=true for adversarial corner cases. Failing cases are shrunk to a minimal reproduction scenario. Passing cases are evidence, not proof.", { spec: S, nemesis: { type: "boolean" }, cases: N, seed: N }, [], async (a) => {
      const P = await import("../src/proof/proof.mjs");
      const r = root();
      const spec = a.nemesis ? P.nemesisSpec(a.spec ? P.loadSpec(r, a.spec) : {}) : P.loadSpec(r, a.spec ?? "");
      if (a.cases) spec.cases = Math.min(a.cases, 500);
      if (a.seed) spec.seed = a.seed;
      return P.runProof(r, spec);
    }),
    tool("kie_investigate", "Causal investigation of a simulation failure (Chronos + world trace): finds the first tick where `condition` holds, the recorded cause chain, restores a snapshot before it, replays unchanged (validity check) and with `change`, bisects the latest tick at which the change still matters, and optionally repeats on other seeds. The JSON keeps recorded causes, statistical correlations, counterfactual results and unverified hypotheses apart.", { condition: S, change: { type: "object" }, seed: N, params: { type: "object" }, ticks: N, every: N, event: S, verify_seeds: { type: "array", items: N } }, ["condition", "change"], async (a) => (await import("../src/chronos/investigate.mjs")).investigate(root(), { condition: a.condition, change: a.change, seed: a.seed ?? 1, params: a.params ?? {}, ticks: Math.min(a.ticks ?? 1200, 200000), every: a.every ?? 30, event: a.event ?? null, verify_seeds: (a.verify_seeds ?? []).slice(0, 8) })),
    tool("kie_connect", "Connect this game to KIE so that kie_causes, kie_futures, kie_balance and kie_story work. First call: finds the class that advances the game, writes kie/adapter.gd and .kie/twin.json (never replaces existing files unless force), runs the game and proves the connection: same seed = same world, saved and restored = same future, settings have an effect. Each failed proof names the variable and the line to look at. After editing kie/adapter.gd or the game, call with check: true.", { sim: { ...S, description: "res:// script that advances the game, if KIE chose the wrong one" }, step: S, force: { type: "boolean" }, check: { type: "boolean" }, ticks: N }, [], async (a) => {
      const C = await import("../src/connect/connect.mjs");
      return a.check ? C.checkConnection(root(), { ticks: a.ticks ?? 240 }) : C.connect(root(), { sim: a.sim, step: a.step, force: a.force, ticks: a.ticks ?? 240 });
    }),
    tool("kie_causes", "Cause Finder: why a simulation fails, without a suspicion to start from. Finds the first tick where `condition` holds (default: \"failure\" in .kie/twin.json), then replays the same world once per lever of the adapter and reports which single changes prevent, delay or hasten it, the smallest change that is enough, the last tick at which it still works, and the recorded cause chain. Use before proposing a fix for a collapse or crisis.", { condition: S, seed: N, params: { type: "object" }, ticks: N, every: N, at: N, levers: { type: "array", items: S }, verify_seeds: { type: "array", items: N } }, [], async (a) => {
      const r = await (await import("../src/causes/causes.mjs")).findCauses(root(), { ...a, max_replays: 200 });
      return { ...r, levers: r.levers?.map(({ end_vars, change, ...l }) => l), recorded: r.recorded && { ...r.recorded, chain: (await import("../src/causes/causes.mjs")).foldChain(r.recorded.chain) } };
    }),
    tool("kie_futures", "Parallel Futures: compare choices from one moment of one world. options = { name: {param: value} }; each is played on `repeats` times under the same set of luck, compared pair by pair with doing nothing (failure share with interval, medians, better/worse/unclear/same). Use to choose between designs or policies with numbers.", { options: { type: "object" }, at: N, ticks: N, repeats: N, seed: N, params: { type: "object" }, timeline: S, failure: S }, ["options"], async (a) => {
      const r = await (await import("../src/futures/futures.mjs")).runFutures(root(), { ...a, repeats: Math.min(a.repeats ?? 24, 100), max_runs: 600 });
      for (const o of r.options) for (const m of Object.values(o.metrics)) delete m.values;
      return r;
    }),
    tool("kie_balance", "Balance Hunter: sweeps every setting of the adapter over several worlds and flags choices without a trade-off, cliffs (a small step flips the outcome), settings that change nothing and settings where every world fails.", { seeds: { type: "array", items: N }, ticks: N, levels: N, only: { type: "array", items: S }, params: { type: "object" } }, [], async (a) => {
      const r = await (await import("../src/balance/balance.mjs")).huntBalance(root(), { ...a, max_runs: 600 });
      return { ...r, settings: undefined };
    }),
    tool("kie_xray", "Economy X-ray of a world trace: per resource the sources, sinks, importers and exporters, routes at capacity, goods moving in circles, what ran dry first and what will.", { trace: S, resource: S }, ["trace"], async (a) => {
      const T = await import("../src/world/trace.mjs");
      return (await import("../src/xray/xray.mjs")).xray(await T.loadTraceStream(insideWorkspace(root(), a.trace)), { resource: a.resource ?? null });
    }),
    tool("kie_story", "Story: causes, parallel futures and flows of a simulation failure in one self-contained HTML page for the person (map, curves and events on one time slider). Returns the file path and a short text.", { condition: S, seed: N, params: { type: "object" }, ticks: N, title: S }, [], async (a) => {
      const St = await import("../src/report/story.mjs");
      const r = await St.tellStory(root(), a);
      return { file: r.file, text: St.renderStory(r) };
    }),
    tool("kie_chronos", "Chronos time travel over a simulation that supports it: op = record | branch | compare | diverge | inspect | list. record runs with periodic state snapshots and hashes (optional breakpoint expression such as \"riots > 0\"); branch restores a timeline at a tick and continues with changed params or seed; compare/diverge find where two timelines' states first differ.", { op: S, id: S, other: S, at: N, tick: N, seed: N, ticks: N, every: N, params: { type: "object" }, breakpoint: S }, ["op"], async (a) => {
      const C = await import("../src/chronos/chronos.mjs");
      const r = root();
      switch (a.op) {
        case "record": return summarizeTimeline(await C.record(r, { seed: a.seed ?? 1, params: a.params ?? {}, ticks: a.ticks ?? 360, every: a.every ?? 30, breakpoint: a.breakpoint ?? null }));
        case "branch": return summarizeTimeline(await C.branch(r, a.id, { at: a.at ?? 0, params: a.params ?? {}, seed: a.seed ?? null, ticks: a.ticks ?? null, breakpoint: a.breakpoint ?? null }));
        case "compare": return { ...C.compare(r, a.id, a.other), rows: undefined };
        case "diverge": return C.firstDivergentTick(r, a.id, a.other);
        case "inspect": return C.inspect(r, a.id, a.tick ?? 0);
        case "list": return C.listTimelines(r);
        default: throw new Error("op must be record, branch, compare, diverge, inspect or list");
      }
    }),
    tool("kie_twin_snapshot", "Digital Twin: run the project's simulation to a tick and save its state (needs .kie/twin.json).", { at: N, seed: N, params: { type: "object" } }, ["at"], async (a) => (await import("../src/twin/twin.mjs")).createSnapshot(root(), { at: a.at, seed: a.seed ?? 1, params: a.params ?? {} })),
    tool("kie_twin_run", "Digital Twin: run isolated instances from a snapshot with parameter changes (validated against the adapter) and seeds; returns aggregated metrics per parameter set.", { snapshot: S, ticks: N, seeds: { type: "array", items: N }, params: { type: "object", description: "name -> value or list of values" } }, ["snapshot", "ticks"], async (a) => {
      const r = await (await import("../src/twin/twin.mjs")).runFromSnapshot(root(), { snapshot: insideWorkspace(root(), a.snapshot), ticks: a.ticks, seeds: a.seeds ?? [1], params: a.params ?? {} });
      return { ok: r.ok, groups: r.groups.map((g) => ({ params: g.params, failed_runs: g.failed_runs, metrics: g.metrics })), result_file: r.result_file };
    }),
    tool("kie_lab_run", "Research Lab: run a defined experiment (.kie/experiments/<name>.json or an inline object) within its budget; returns verdicts with statistics, counterexamples and sensitivity.", { experiment: S, definition: { type: "object" } }, [], async (a) => {
      const L = await import("../src/lab/lab.mjs");
      const r = await L.runExperiment(root(), a.definition ?? a.experiment);
      return { overall: r.overall, conditions: r.conditions.map((c) => ({ condition: c.condition, verdict: c.verdict, stats: c.stats, counterexamples: c.counterexamples })), failure_conditions_triggered: r.failure_conditions_triggered, sensitivity: r.sensitivity, budget: r.budget, report: r.report_dir };
    }),
    tool("kie_history", "Project Time Machine: recent KIE events (tasks, simulations, knowledge, skills).", { kind: S, limit: N }, [], ({ kind, limit }) => readHistory(root(), { kind, limit: limit ?? 30 })),
  ];
}

main(process.argv.slice(2)).catch((e) => {
  process.stderr.write(`kie: ${e.message}\n`);
  process.exitCode = process.exitCode || 1;
});
