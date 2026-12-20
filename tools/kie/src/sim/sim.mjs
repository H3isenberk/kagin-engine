// Kagin Simulation Grid: batch headless runs with seeds and parameter sweeps,
// determinism checks, assertions, aggregation and baselines. Results are structured
// summaries so an agent reads one small JSON instead of every tick.
//
// Scenario file (.kie/scenarios/<name>.json):
// {
//   "name": "economy-baseline", "project": ".",           // folder with project.godot, relative to the workspace
//   "scene": "res://sim/economy_sim.tscn",                  // or "script": "res://sim/run.gd" (a SceneTree script)
//   "frames": 600, "fixed_fps": 60, "timeout_s": 120,
//   "seeds": [1, 2, 3], "params": { "tax_rate": [0.1, 0.2] }, // cartesian sweep
//   "determinism": true,                                    // rerun the first seed and compare KIE_STATE hashes
//   "assert": [ { "metric": "population", "agg": "min", "op": ">", "value": 100 } ],
//   "baseline": { "metrics": ["tick_ms"], "tolerance_pct": 15 }
// }
import { findProject, insideWorkspace } from "../project.mjs";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { recordHistory } from "../knowledge/knowledge.mjs";

export function resolveGodot(workspace) {
  // A macOS app bundle is accepted too: the program is inside it.
  if (process.env.KIE_GODOT) return process.env.KIE_GODOT.replace(/\.app\/?$/, ".app/Contents/MacOS/Godot");
  const kieRoot = process.env.KIE_ROOT ?? resolve(new URL("../../../../", import.meta.url).pathname);
  const bin = join(kieRoot, "upstream", "godot", "bin");
  if (existsSync(bin)) {
    const pick = readdirSync(bin)
      .filter((f) => /^godot\..*editor.*(x86_64|arm64|universal)(\.mono)?(\.exe)?$/.test(f) || /\.app$/.test(f))
      .sort();
    // A C# (.mono) editor build is preferred: it also runs projects without C#.
    const exe = pick.find((f) => /\.mono(\.exe)?$/.test(f)) ?? pick.find((f) => !f.endsWith(".app"));
    if (exe) return join(bin, exe);
    if (pick[0]) return join(bin, pick[0], "Contents", "MacOS", "Godot");
  }
  return "godot";
}

/** Stops with advice when there is no Godot to run, instead of failing later on a missing result. */
export function requireGodot(godot) {
  const found = /[\\/]/.test(godot)
    ? existsSync(godot)
    : (process.env.PATH ?? "").split(delimiter).some((d) => d && (existsSync(join(d, godot)) || existsSync(join(d, `${godot}.exe`))));
  if (!found) throw new Error(`Godot was not found (${godot}). Set KIE_GODOT to your Godot editor, for example: export KIE_GODOT=/Applications/Godot.app  (or build the KIE editor: tools/build-editor.sh)`);
  return godot;
}

/**
 * What a scenario may make Godot run: a scene or script inside the project (res://, no ".."),
 * a project folder inside the workspace, and bounded frames and timeouts. Checked before every run.
 */
export function checkRunTarget(workspace, scenario) {
  for (const k of ["scene", "script"]) {
    const v = scenario[k];
    if (v == null) continue;
    if (typeof v !== "string" || !v.startsWith("res://") || v.includes("..")) throw new Error(`Scenario ${k} must be a res:// path inside the project: ${v}`);
  }
  const projectDir = insideWorkspace(workspace, scenario.project ?? (existsSync(join(workspace, "project.godot")) ? "." : findProject(workspace) ?? "."));
  const frames = scenario.frames ?? 600;
  if (!Number.isInteger(frames) || frames < 1 || frames > 10_000_000) throw new Error("frames must be an integer from 1 to 10,000,000");
  const t = scenario.timeout_s ?? 120;
  if (!(t > 0 && t <= 6 * 3600)) throw new Error("timeout_s must be between 0 and 21600");
  return projectDir;
}

export function loadScenario(workspace, nameOrPath) {
  if (nameOrPath && typeof nameOrPath === "object") return structuredClone(nameOrPath);
  const byPath = /[\/\\]/.test(nameOrPath) || nameOrPath.endsWith(".json") && existsSync(nameOrPath);
  if (!byPath && !/^[\w.-]+$/.test(nameOrPath)) throw new Error(`Bad scenario name: ${nameOrPath}`);
  const p = byPath ? insideWorkspace(workspace, nameOrPath) : join(workspace, ".kie", "scenarios", `${nameOrPath.replace(/\.json$/, "")}.json`);
  if (!existsSync(p)) throw new Error(`Scenario not found: ${nameOrPath}`);
  const s = JSON.parse(readFileSync(p, "utf8"));
  s.name ??= basename(p, ".json");
  return s;
}

export function listScenarios(workspace) {
  const d = join(workspace, ".kie", "scenarios");
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      try {
        const s = JSON.parse(readFileSync(join(d, f), "utf8"));
        return { name: s.name ?? f.replace(/\.json$/, ""), scene: s.scene, script: s.script, seeds: (s.seeds ?? [0]).length, params: Object.keys(s.params ?? {}) };
      } catch {
        return { name: f, error: "invalid JSON" };
      }
    });
}

function sweep(params = {}) {
  let combos = [{}];
  for (const [k, values] of Object.entries(params)) {
    const next = [];
    for (const c of combos) for (const v of Array.isArray(values) ? values : [values]) next.push({ ...c, [k]: v });
    combos = next;
  }
  return combos;
}

const ERROR_RE = /^(SCRIPT ERROR|ERROR|USER ERROR|Parse Error|   at: )/;

/** One headless run. Resolves to a structured record, never rejects. */
export function runOnce({ godot, projectDir, scenario, seed, params, inputsFile = null, recordFile = null, worldFile = null, extraArgs = [] }) {
  return new Promise((resolveRun) => {
    const args = ["--headless", "--path", projectDir];
    if (scenario.fixed_fps) args.push("--fixed-fps", String(scenario.fixed_fps));
    if (scenario.script) args.push("--script", scenario.script);
    else if (scenario.scene) args.push(scenario.scene);
    args.push("--", "--kie-run=1", `--kie-seed=${seed}`, `--kie-frames=${scenario.frames ?? 600}`, `--kie-params=${JSON.stringify(params)}`);
    if (inputsFile) args.push(`--kie-inputs=${inputsFile}`);
    if (recordFile) args.push(`--kie-record=${recordFile}`);
    if (worldFile) {
      const w = typeof scenario.world === "object" ? scenario.world : {};
      args.push(`--kie-world=${worldFile}`, `--kie-world-sample=${w.sample ?? 30}`);
      if (w.max_records) args.push(`--kie-world-max=${w.max_records}`);
    }
    args.push(...extraArgs);
    const started = Date.now();
    const child = spawn(godot, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, KIE_BRIDGE: "0", KIE_AGENT_SERVER: "0" } });
    const rec = { seed, params, recording: recordFile, world: worldFile, metrics: {}, series: {}, asserts: [], states: [], chronos: [], errors: [], done: false, exit_code: null, ms: 0, timed_out: false };
    let out = "";
    let err = "";
    const onLine = (line, isErr) => {
      const m = /^KIE_(METRIC|STATE|ASSERT|DONE|CHRONOS) (.*)$/.exec(line);
      if (m) {
        let d;
        try {
          d = JSON.parse(m[2]);
        } catch {
          return;
        }
        if (m[1] === "METRIC") {
          rec.metrics[d.name] = d.value;
          (rec.series[d.name] ??= []).push(d.value);
        } else if (m[1] === "STATE") rec.states.push(`${d.frame}:${d.hash}`);
        else if (m[1] === "ASSERT") rec.asserts.push(d);
        else if (m[1] === "DONE") rec.done = true;
        else if (m[1] === "CHRONOS" && rec.chronos.length < 100000) rec.chronos.push(d);
      } else if (ERROR_RE.test(line) && rec.errors.length < 20) {
        rec.errors.push(line.trim().slice(0, 300));
        // A script error usually leaves the engine idling until the timeout. Give it a
        // short grace period to finish, then stop it (scenario.continue_on_error opts out).
        if (!scenario.continue_on_error && !rec.error_kill) {
          rec.error_kill = setTimeout(() => {
            if (!rec.done) {
              rec.stopped_on_error = true;
              child.kill("SIGKILL");
            }
          }, (scenario.error_grace_s ?? 3) * 1000);
        }
      }
    };
    const pump = (chunk, isErr) => {
      let buf = (isErr ? err : out) + chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        onLine(buf.slice(0, nl), isErr);
        buf = buf.slice(nl + 1);
      }
      if (isErr) err = buf;
      else out = buf;
    };
    child.stdout.setEncoding("utf8").on("data", (c) => pump(c, false));
    child.stderr.setEncoding("utf8").on("data", (c) => pump(c, true));
    const timer = setTimeout(() => {
      rec.timed_out = true;
      child.kill("SIGKILL");
    }, (scenario.timeout_s ?? 120) * 1000);
    child.on("error", (e) => {
      rec.errors.push(`Could not start Godot (${godot}): ${e.message}`);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(rec.error_kill);
      delete rec.error_kill;
      rec.exit_code = code;
      rec.ms = Date.now() - started;
      // Series are summarised to keep results small.
      for (const [k, v] of Object.entries(rec.series)) rec.series[k] = v.length;
      resolveRun(rec);
    });
  });
}

let resultCounter = 0;

export async function pool(tasks, jobs) {
  const results = new Array(tasks.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(jobs, tasks.length) }, async () => {
      while (next < tasks.length) {
        const i = next++;
        results[i] = await tasks[i]();
      }
    }),
  );
  return results;
}

function stats(values) {
  const n = values.length;
  if (!n) return null;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  return { n, mean: +mean.toFixed(6), min: Math.min(...values), max: Math.max(...values), stddev: +sd.toFixed(6) };
}

const OPS = { ">": (a, b) => a > b, ">=": (a, b) => a >= b, "<": (a, b) => a < b, "<=": (a, b) => a <= b, "==": (a, b) => a === b, "!=": (a, b) => a !== b };

export async function runScenario(workspace, nameOrPath, { record = false, jobs = Math.max(1, Math.min(4, Math.floor(cpus().length / 2))), godot = null, log = () => {}, ephemeral = false } = {}) {
  const scenario = loadScenario(workspace, nameOrPath);
  if (record) scenario.record = true;
  const projectDir = checkRunTarget(workspace, scenario);
  if (!existsSync(join(projectDir, "project.godot"))) throw new Error(`No project.godot in ${projectDir}`);
  const exe = requireGodot(godot ?? resolveGodot(workspace));
  const seeds = scenario.seeds ?? [0];
  const combos = sweep(scenario.params);
  // Automated playtesting: an input plan (replayed events and/or a seeded bot) goes to the
  // game's KieSim driver through a temp file; recordings land in .kie/sim/recordings.
  const inputsFile = writeInputPlan(workspace, scenario);
  const recDir = join(workspace, ".kie", "sim", "recordings");
  if (scenario.record) mkdirSync(recDir, { recursive: true });
  const recordFor = (seed, params) => (scenario.record ? join(recDir, `${scenario.name}-seed${seed}-${createHashShort(JSON.stringify(params))}.json`) : null);
  // World Observatory traces: the first run of each parameter set, or every run with all_runs.
  const worldDir = join(workspace, ".kie", "sim", "world");
  if (scenario.world) mkdirSync(worldDir, { recursive: true });
  const worldFor = (seed, params) => {
    if (!scenario.world) return null;
    if (!(typeof scenario.world === "object" && scenario.world.all_runs) && seed !== seeds[0]) return null;
    return join(worldDir, `${scenario.name}-seed${seed}-${createHashShort(JSON.stringify(params))}.jsonl`);
  };
  const tasks = [];
  for (const params of combos) for (const seed of seeds) tasks.push(() => runOnce({ godot: exe, projectDir, scenario, seed, params, inputsFile, recordFile: recordFor(seed, params), worldFile: worldFor(seed, params), extraArgs: scenario.extra_args ?? [] }));
  const started = Date.now();
  const runs = await pool(tasks, jobs);
  log(`ran ${runs.length} simulations in ${Date.now() - started} ms`);

  let determinism = null;
  if (scenario.determinism && runs.length) {
    const again = await runOnce({ godot: exe, projectDir, scenario, seed: seeds[0], params: combos[0], inputsFile, extraArgs: scenario.extra_args ?? [] });
    const a = runs[0].states.join(",");
    const b = again.states.join(",");
    let firstDiff = null;
    for (let i = 0; i < Math.max(runs[0].states.length, again.states.length); i++) {
      if (runs[0].states[i] !== again.states[i]) {
        firstDiff = runs[0].states[i] ?? again.states[i];
        break;
      }
    }
    determinism = { checked: runs[0].states.length > 0, deterministic: a === b && a.length > 0, checkpoints: runs[0].states.length, first_divergence: firstDiff };
  }

  const groups = combos.map((params) => {
    const rs = runs.filter((r) => JSON.stringify(r.params) === JSON.stringify(params));
    const names = [...new Set(rs.flatMap((r) => Object.keys(r.metrics)))];
    const metrics = Object.fromEntries(names.map((n) => [n, stats(rs.map((r) => r.metrics[n]).filter((v) => typeof v === "number"))]));
    return { params, runs: rs.length, failed_runs: rs.filter((r) => r.exit_code !== 0 || r.timed_out || !r.done).length, errors: [...new Set(rs.flatMap((r) => r.errors))].slice(0, 10), failed_asserts: rs.flatMap((r) => r.asserts.filter((x) => !x.ok).map((x) => ({ seed: r.seed, ...x }))).slice(0, 20), metrics };
  });

  const assertions = [];
  for (const a of scenario.assert ?? []) {
    for (const g of groups) {
      const st = g.metrics[a.metric];
      const val = st ? st[a.agg ?? "mean"] : undefined;
      assertions.push({ ...a, params: g.params, actual: val ?? null, ok: val !== undefined && OPS[a.op]?.(val, a.value) === true });
    }
  }

  let regression = null;
  const basePath = join(workspace, ".kie", "sim", "baselines", `${scenario.name}.json`);
  if (scenario.baseline && existsSync(basePath)) {
    const base = JSON.parse(readFileSync(basePath, "utf8"));
    const tol = scenario.baseline.tolerance_pct ?? 10;
    regression = [];
    // Each parameter combination is compared with the same combination in the baseline.
    // Any change beyond the tolerance, up or down, is flagged: the person decides if it is good.
    for (const g of groups) {
      const was = base.groups?.find((b) => JSON.stringify(b.params) === JSON.stringify(g.params));
      if (!was) continue;
      for (const m of scenario.baseline.metrics ?? []) {
        const now = g.metrics[m]?.mean;
        const before = was.metrics?.[m]?.mean;
        if (now === undefined || before === undefined) continue;
        const pct = before === 0 ? (now === 0 ? 0 : 100) : ((now - before) / Math.abs(before)) * 100;
        regression.push({ metric: m, params: g.params, baseline: before, current: now, change_pct: +pct.toFixed(2), regressed: Math.abs(pct) > tol });
      }
    }
  }

  const ok = groups.every((g) => g.failed_runs === 0) && assertions.every((a) => a.ok) && (determinism?.deterministic ?? true) && !(regression ?? []).some((r) => r.regressed);
  const result = {
    scenario: scenario.name,
    world_traces: runs.map((r) => r.world).filter(Boolean),
    ok,
    godot: exe,
    runs: runs.length,
    wall_ms: Date.now() - started,
    determinism,
    assertions,
    regression,
    groups,
  };
  const dir = join(workspace, ".kie", "sim", "results");
  mkdirSync(dir, { recursive: true });
  // The process id and a counter keep runs that finish in the same millisecond apart.
  const file = join(dir, `${scenario.name}-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}-${++resultCounter}.json`);
  writeFileSync(file, JSON.stringify({ ...result, raw_runs: runs }, null, 1));
  result.result_file = file;
  // Ephemeral: one probe of a larger analysis. The caller reads the file once and removes it.
  if (!ephemeral) recordHistory(workspace, { kind: "simulation", scenario: scenario.name, ok, runs: runs.length, file });
  return result;
}

function createHashShort(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return h.toString(16);
}

/**
 * scenario.inputs: { bot: {actions, hold_min, hold_max, idle}, events: [{frame, action, pressed}],
 *                    replay: "<path to a kie-inputs/1 recording, relative to the workspace>" }
 */
export function writeInputPlan(workspace, scenario) {
  const inp = scenario.inputs;
  if (!inp) return null;
  const plan = { schema: "kie-inputs/1", events: [...(inp.events ?? [])] };
  if (inp.replay) {
    const rec = JSON.parse(readFileSync(resolve(workspace, inp.replay), "utf8"));
    plan.events.push(...(rec.events ?? []));
  }
  if (inp.bot) plan.bot = inp.bot;
  plan.actions = [...new Set([...(inp.bot?.actions ?? []), ...plan.events.map((e) => e.action)])];
  const file = join(mkdtempSync(join(tmpdir(), "kie-inputs-")), "plan.json");
  writeFileSync(file, JSON.stringify(plan));
  return file;
}

export function saveBaseline(workspace, resultFile) {
  const r = JSON.parse(readFileSync(resultFile, "utf8"));
  const dir = join(workspace, ".kie", "sim", "baselines");
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${r.scenario}.json`);
  writeFileSync(p, JSON.stringify({ scenario: r.scenario, saved: new Date().toISOString(), from: resultFile, groups: r.groups }, null, 1));
  recordHistory(workspace, { kind: "simulation", action: "baseline", scenario: r.scenario });
  return p;
}
