// kie connect: from "a Godot project" to "KIE can explain it" in one command.
//   1. find the class that advances the game (scan.mjs)
//   2. copy the KIE addon, write res://kie/adapter.gd and .kie/twin.json
//   3. run the game briefly and look which numbers are settings and which are results
//   4. prove the connection: same seed = same world, saved and restored = same future,
//      settings change something; every failed proof names the place that breaks it
// Files that already exist are never changed unless the person says --force (then a copy is kept).
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { autoLevers } from "../causes/levers.mjs";
import { defaultJobs } from "../causes/causes.mjs";
import { branch, record, removeTimeline } from "../chronos/chronos.mjs";
import { recordHistory } from "../knowledge/knowledge.mjs";
import { findProject } from "../project.mjs";
import { pool, resolveGodot, requireGodot } from "../sim/sim.mjs";
import { loadAdapter } from "../twin/twin.mjs";
import { findCandidates, findHazards, planAdapter, readProject } from "./scan.mjs";

const ADDON = fileURLToPath(new URL("../../../../engine/addons/kie_sim/", import.meta.url));
const RUNNER = "res://addons/kie_sim/kie_runner.tscn";
const FILES = ["kie_sim.gd", "kie_world.gd", "kie_chronos.gd", "kie_state.gd", "kie_adapter.gd", "kie_runner.gd", "kie_runner.tscn"];

/** Start Godot headless on the project; collect its lines. Used for probing and diffs. */
function godotRun(godot, proj, args, timeoutMs = 60000) {
  return new Promise((done) => {
    const child = spawn(godot, ["--headless", "--path", proj, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, KIE_BRIDGE: "0", KIE_AGENT_SERVER: "0" } });
    let text = "";
    let grace = null;
    const add = (c) => {
      if (text.length < 8_000_000) text += c;
      // After a script error the engine usually idles for ever: give it three seconds, then stop.
      if (!grace && /^SCRIPT ERROR/m.test(c)) grace = setTimeout(() => child.kill("SIGKILL"), 3000);
    };
    child.stdout.setEncoding("utf8").on("data", add);
    child.stderr.setEncoding("utf8").on("data", add);
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); done({ code: null, text: String(e.message) }); });
    child.on("close", (code, signal) => { clearTimeout(timer); clearTimeout(grace); done({ code, text, timed_out: signal === "SIGKILL" && !grace }); });
  });
}
const marked = (text, tag) => { const l = text.split("\n").find((x) => x.startsWith(tag + " ")); return l ? JSON.parse(l.slice(tag.length + 1)) : null; };
/** Godot prints "SCRIPT ERROR: ..." and then "   at: function (file:line)": join them. */
export function scriptErrors(text) {
  const out = [], L = text.split("\n");
  L.forEach((l, i) => { const m = /^(?:SCRIPT ERROR|USER ERROR|ERROR): (.*)$/.exec(l); if (m && !/leaked at exit|still in use at exit|PagedAllocator|ObjectDB/.test(l)) { const at = /\((res:\/\/[^)]+)\)/.exec(L.slice(i + 1, i + 4).join(" "))?.[1]; out.push(m[1].trim() + (at ? ` (${at.replace("res://", "")})` : "")); } });
  return [...new Set(out)].slice(0, 12);
}

const GD_TYPES = { 1: "boolean", 2: "integer", 3: "number" };
const NOT_A_SETTING = /^_|(^|[._])(tick|day|turn|frame|time|step|id|index|idx|version|debug|seed|month|year|hour)$|_count$/i;

/** A range to try: from the editor hint, else around the value. Always a guess to look over. */
export function guessRange(v, type, hint = 0, hintString = "") {
  if (hint === 1) { const [a, b] = hintString.split(",").map(Number); if (Number.isFinite(a) && Number.isFinite(b) && b > a) return { min: a, max: b, sure: true }; }
  if (type === "integer") return v > 0 ? { min: 0, max: v * 2 } : v < 0 ? { min: v * 2, max: 0 } : { min: 0, max: 10 };
  return v > 0 && v <= 1 ? { min: 0, max: 1 } : v > 1 ? { min: 0, max: +(v * 2).toPrecision(6) } : v < 0 ? { min: +(v * 2).toPrecision(6), max: 0 } : { min: 0, max: 1 };
}

/** Weather and dice are luck, not a choice: KIE reports them apart and never recommends them. */
const LUCK = /chance|probab|weather|drought|rain|storm|disaster|luck/i;
const STOCK = /^(food|water|wood|firewood|fuel|coal|money|gold|cash|credits|treasury|materials?|supplies|medicine|grain|ammo|energy|power|steel|stone|iron|tools|health|hp|morale)$/i, STOCKS = /^(stocks?|stockpiles?|resources|storage|inventory|supplies|goods)$/i;
const BAD = /(crises|crisis|riot|death|dead|collapse|lost|bankrupt|game_over|defeat|failed|starv|casualt)/i;
const VITAL = /(^|_)(population|people|citizens|health|hp|lives|alive|treasury|money|food)$/i;
export function guessGoals(names) {
  names = names.filter((n) => !/(_day|_days|_id|_ids|_time|_year|_tick|_seed|_streak|_index|_age)$/i.test(n)); // when it happened, not how often
  const failure = names.filter((n) => BAD.test(n)).sort((a, b) => /cris|collapse|over|defeat/i.test(b) - /cris|collapse|over|defeat/i.test(a))[0];
  // People first: a world without money goes on, a world without people does not.
  const vital = [/(^|_)(alive|population|people|citizens)$/i, /(^|_)(health|hp|lives)$/i, /./].map((re) => names.find((n) => VITAL.test(n) && re.test(n))).find(Boolean);
  const objectives = {};
  for (const n of names) if (Object.keys(objectives).length < 5) { if (BAD.test(n) || /unrest|debt|pollution|crime|hunger/i.test(n)) objectives[n] = "min"; else if (VITAL.test(n) || /happiness|score|wealth|income|stability|trust/i.test(n)) objectives[n] = "max"; }
  return { failure: failure ? `${failure} > 0` : vital ? `${vital} <= 0` : null, objectives };
}

function installAddon(proj, force) {
  const dir = join(proj, "addons", "kie_sim"), added = [], kept = [];
  mkdirSync(dir, { recursive: true });
  for (const f of FILES) {
    const to = join(dir, f), src = readFileSync(join(ADDON, f), "utf8");
    if (!existsSync(to)) { writeFileSync(to, src); added.push(f); }
    else if (readFileSync(to, "utf8") !== src) { if (force) { writeFileSync(to, src); added.push(f); } else kept.push(f); }
  }
  return { added, kept };
}

function adapterSource(plan) {
  const { candidate: c, ctor, setup, notes, decision } = plan;
  const L = ['extends "res://addons/kie_sim/kie_adapter.gd"', "## Written by `kie connect`. Edit it freely; `kie connect --check` tells you whether it works.", `## Found: ${c.script}, ${c.why.join(", ")}.`, ""];
  if (!c.autoload && !c.scene && !c.inside) L.push(`const Sim := preload("${c.script}")`, "");
  L.push("", "## A fresh world. The same seed and params must give the same world.", "func start(seed_value: int, params: Dictionary) -> void:");
  for (const n of notes) L.push(`\t# Please check: ${n}.`);
  if (c.kind === "frames") L.push("\tframes = true  # the game advances by itself, one physics frame per tick");
  if (c.autoload) L.push(`\tsim = host.get_node("/root/${c.autoload}")`);
  else if (c.inside) L.push(`\tsim = open_scene("${c.inside.scene}", ^"${c.inside.node}", seed_value)`);
  else if (c.scene) L.push(`\tsim = load("${c.scene}").instantiate()`);
  else L.push(`\tsim = Sim.new(${ctor.code.join(", ")})`);
  if (setup) L.push(...(c.kind === "object" || c.autoload || c.inside ? [] : ["\thost.add_child(sim)"]), `\tsim.${setup.name}(${setup.code.join(", ")})`);
  const seeded = [...ctor.code, ...(setup?.code ?? [])].some((x) => x.includes("seed_value"));
  if (!seeded) L.push("\t_seed_generators(seed_value)");
  const answer = !decision ? [] : [`\t# The game waits until somebody decides. The setting "decisions" says how: first, last or random option.`, ...(decision.limits ? [`\t# ${decision.limits.call ? "The game itself says which options are possible" : "Please check"}: ${decision.limits.name}() in ${decision.limits.where}.`] : []), `\tif is_waiting(sim.${decision.pending}):`, `\t\tsim.${decision.method}(choose(sim.${decision.pending}${decision.limits?.call ? `, ${decision.limits.call}` : ""}))`];
  if (c.kind !== "frames") L.push("", "", "## One tick: a day, a turn, a step.", "func step() -> void:", ...answer, c.args_missing ? `\t# Please complete: ${c.method}() needs arguments that KIE does not know.\n\tsim.${c.method}()` : `\tsim.${c.method}(${c.delta ? "1.0 / 60.0" : ""})`);
  if (!seeded) L.push("", "", "## The game takes no seed, so its random generators get one here.", "func _seed_generators(seed_value: int) -> void:", "\tfor n in KState.script_vars(sim):", "\t\tvar g = sim.get(n)", "\t\tif g is RandomNumberGenerator:", '\t\t\tg.seed = hash("%s:%d" % [n, seed_value])');
  if ([...ctor.code, ...(setup?.code ?? [])].some((x) => x.startsWith("_rng"))) L.push("", "", "func _rng(seed_value: int) -> RandomNumberGenerator:", "\tvar r := RandomNumberGenerator.new()", "\tr.seed = seed_value", "\treturn r");
  return L.join("\n") + "\n";
}

async function probe(godot, proj, n, frames) {
  const r = await godotRun(godot, proj, [...(frames ? ["--fixed-fps", "60"] : []), RUNNER, "--", "--kie-run=1", "--kie-seed=1", `--kie-frames=${n}`, "--kie-params={}", `--kie-probe=${n}`], 60000);
  return { result: marked(r.text, "KIE_PROBE"), errors: scriptErrors(r.text), broken: /^SCRIPT ERROR/m.test(r.text), timed_out: r.timed_out };
}

/** opts: sim (res:// script), step (method), force, check (default true), godot, ticks. */
export async function connect(ws, { sim = null, step = null, force = false, check = true, godot = null, ticks = 240, log = () => {} } = {}) {
  const proj = findProject(ws);
  if (!proj) throw new Error("No Godot project (project.godot) here, above, or in one direct subfolder.");
  godot = requireGodot(godot ?? resolveGodot(ws));
  const twin = join(ws, ".kie", "twin.json"), file = join(proj, "kie", "adapter.gd");
  const done = [], guesses = [];
  if ((existsSync(twin) || existsSync(file)) && !force) {
    if (sim || step) throw new Error("This project is already connected (.kie/twin.json or kie/adapter.gd exists). Edit those files, or pass --force to write new ones (copies are kept).");
    return { connected: true, already: true, files: [], check: await checkConnection(ws, { godot, ticks, log }) };
  }
  const p = readProject(proj);
  const found = findCandidates(p);
  let c = found[0];
  if (sim) {
    c = found.find((x) => x.script === sim || x.script.endsWith("/" + sim));
    if (!c) {
      const s = p.scripts.find((x) => x.path === sim || x.path.endsWith("/" + sim));
      if (!s) throw new Error(`No script ${sim} in this project.`);
      const f = s.funcs[step ?? ""];
      if (!f) throw new Error(`${s.path} has no method that KIE recognises as a tick. Name it with --step. Methods: ${Object.keys(s.funcs).slice(0, 25).join(", ")}`);
      c = { script: s.path, method: f.name, kind: /^(Node|Control|Canvas)/.test(s.extends) ? "node" : "object", delta: f.args.length === 1 && /delta|dt/.test(f.args[0].name), args_missing: f.args.some((a) => a.default === undefined) && !(f.args.length === 1 && /delta|dt/.test(f.args[0].name)), autoload: Object.entries(p.autoloads).find(([, v]) => v === s.path)?.[0] ?? null, scene: null, extends: s.extends, why: ["named by you"], score: 0 };
    }
  }
  if (!c) return { connected: false, candidates: [], message: 'KIE found no class that advances the game (a method such as step, tick, advance, next_turn, or _physics_process). Name it: kie connect --sim res://path/to/script.gd --step method_name. For a game core outside GDScript, write kie/adapter.gd by hand: see docs/CONNECT.md.' };
  if (step && c.method !== step) {
    const f = p.scripts.find((x) => x.path === c.script).funcs[step];
    if (!f) throw new Error(`${c.script} has no method ${step}.`);
    c = { ...c, method: step, kind: c.kind === "frames" ? "node" : c.kind, delta: f.args.length === 1 && /delta|dt/.test(f.args[0].name), args_missing: f.args.some((a) => a.default === undefined) && !(f.args.length === 1 && /delta|dt/.test(f.args[0].name)) };
  }
  const plan = planAdapter(p, c);
  log(`connecting ${c.script} (${c.method})`);
  const backup = (path) => { if (existsSync(path)) { let n = 1; while (existsSync(`${path}.bak${n}`)) n++; copyFileSync(path, `${path}.bak${n}`); done.push(`${path}.bak${n}`); } };
  const addon = installAddon(proj, force);
  backup(file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, adapterSource(plan));
  done.push(file);
  // class_name types only exist after Godot has seen the project once.
  let imported = null;
  if (!existsSync(join(proj, ".godot", "global_script_class_cache.cfg"))) {
    log("first import of the project");
    const v = (await godotRun(godot, proj, ["--version"], 20000)).text.match(/^(\d+\.\d+)\./m)?.[1], want = /config\/features=PackedStringArray\("(\d+\.\d+)"/.exec(readFileSync(join(proj, "project.godot"), "utf8"))?.[1];
    await godotRun(godot, proj, ["--import"], 170000);
    if (v && want && v !== want) imported = `the project is made for Godot ${want} and was imported with ${v}: some .import files may have changed. Set KIE_GODOT to a Godot ${want} to avoid that`;
  }

  log("running it briefly to see what changes");
  const pr = await probe(godot, proj, 60, c.kind !== "object");
  const rel = (x) => x.slice(ws.length + 1);
  // A parse error in the game's own code: nothing about the connection is wrong yet, the game cannot start at all.
  const own = pr.errors.find((e) => /^Parse Error/.test(e) && !/\((addons\/kie_sim|kie)\//.test(e));
  if (own) return { connected: false, files: done.map(rel), addon, candidate: c, errors: pr.errors, game_broken: own, message: `The game itself does not start with this Godot, with or without KIE: ${own}. Repair that line first, then run: kie connect --force` };
  if (!pr.result || pr.broken) return { connected: false, files: done.map(rel), addon, candidate: c, candidates: found.slice(0, 5), errors: pr.errors, message: `The adapter was written, but the game did not run cleanly with it${pr.timed_out ? " (no answer in 60 s)" : ""}. Fix kie/adapter.gd (start and step), then run: kie connect --check` };
  const params = {};
  for (const [k, v] of Object.entries(plan.params)) {
    if (v.type === "enum") { params[k] = { type: "enum", values: v.values, default: v.value, structural: true }; continue; }
    const type = v.type === "int" ? "integer" : v.type === "bool" ? "boolean" : "number";
    params[k] = { type, ...(type === "boolean" ? {} : guessRange(v.value, type)), default: v.value, ...(v.constructor_only ? { structural: true } : {}) };
    if (v.constructor_only && type !== "boolean") params[k].min = Math.max(params[k].min, type === "integer" ? 1 : 0);
  }
  // A dictionary in which something changes by itself is a record of the game, not a list of rules.
  const group = (n) => n.split(".").slice(0, -1).join(".");
  const records = new Set(pr.result.settings.filter((s) => s.changes && s.name.includes(".")).map((s) => group(s.name)));
  const nested = (n) => n.split(".").length > 2 || Object.hasOwn(p.autoloads, n.split(".")[0]);
  if (plan.decision && c.kind !== "frames") params.decisions = { type: "enum", values: ["first", "last", "random"], default: "first" };
  for (const s of pr.result.settings) {
    if ((s.name.includes(".") && !nested(s.name) && records.has(group(s.name))) || plan.part_fields.has(s.name.split(".").at(-1)) || params[s.name] || s.changes || NOT_A_SETTING.test(s.name) || [s.name, s.name.split(".")[0]].some((n) => plan.assigned.has(n) || plan.state.has(n)) || Object.keys(params).length >= 40) continue;
    const type = GD_TYPES[s.type], { sure, ...range } = type === "boolean" ? {} : guessRange(s.value, type, s.hint, s.hint_string);
    params[s.name] = { type, ...range, default: s.value, ...(LUCK.test(s.name) ? { kind: "world" } : {}) };
    if (!sure && type !== "boolean") guesses.push(s.name);
  }
  // Games often keep their rules in constants, which nobody can change while they run. What can always be
  // tried is help: a little more of a stock at one moment. It shows what was missing, and when.
  for (const s of pr.result.settings) {
    const a = s.name.split(".")[0], b = s.name.split(".").at(-1);
    if (params[s.name] || s.type === 1 || !(STOCK.test(b) || (a !== b && STOCKS.test(a))) || Object.values(params).filter((x) => x.kind === "help").length >= 12) continue;
    const top = pr.result.vars.find((v) => v.name === s.name.replaceAll(".", "_").replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase());
    const most = Math.max(10, Math.abs(s.value), Math.abs(top?.after ?? 0), Math.abs(top?.before ?? 0));
    params[`add:${s.name}`] = { type: s.type === 2 ? "integer" : "number", min: 0, max: +(2 * most).toPrecision(2), default: 0, kind: "help" };
  }
  const watch = pr.result.vars.filter((v) => (v.changes || plan.assigned.has(v.name) || /^(total|mean|average)_/.test(v.name) || [...plan.part_fields].some((f) => v.name.endsWith(`_${f}`))) && !/^_/.test(v.name) && /^[A-Za-z_]\w*$/.test(v.name) && !/^(tick|frame)$/.test(v.name)).map((v) => v.name).slice(0, 60);
  const goals = guessGoals(watch);
  const t = {
    name: p.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "game",
    scene: RUNNER,
    snapshot: { in: "--kie-snapshot-in", out: "--kie-snapshot-out", at: "--kie-snapshot-at" },
    chronos: true, timeout_s: 120, ...(c.kind === "object" ? {} : { fixed_fps: 60 }),
    params, metrics: watch,
    ...(goals.failure ? { failure: goals.failure } : {}), ...(Object.keys(goals.objectives).length ? { objectives: goals.objectives } : {}),
  };
  backup(twin);
  mkdirSync(dirname(twin), { recursive: true });
  writeFileSync(twin, JSON.stringify(t, null, 2) + "\n");
  done.push(twin);
  if (watch.length) writeFileSync(file, readFileSync(file, "utf8").replace("func start(seed_value: int, params: Dictionary) -> void:\n", `func start(seed_value: int, params: Dictionary) -> void:\n\twatch = ${JSON.stringify(watch)}\n`));
  recordHistory(ws, { kind: "connect", sim: c.script, step: c.method });
  const out = {
    connected: true, candidate: c, other_candidates: found.filter((x) => x.script !== c.script).slice(0, 4).map(({ script, method, score }) => ({ script, method, score })), files: done.map(rel), addon,
    settings: Object.keys(params), watch, entities: pr.result.entities, failure: goals.failure, objectives: goals.objectives,
    please_check: [...plan.notes, ...(plan.decision?.limits && !plan.decision.limits.call ? [`the game limits which options are allowed: ${plan.decision.limits.name}() in ${plan.decision.limits.where}. Use it in step() of kie/adapter.gd`] : []), ...(imported ? [imported] : []), ...(guesses.length ? [`the ranges of ${guesses.slice(0, 12).join(", ")}${guesses.length > 12 ? ` and ${guesses.length - 12} more` : ""} in .kie/twin.json are guesses`] : []), ...(goals.failure ? [`"failure": "${goals.failure}" is a guess from the names`] : ['there is no "failure" condition yet: add one to .kie/twin.json, for example "population < 100"'])],
    errors: pr.errors,
  };
  if (check) out.check = await checkConnection(ws, { godot, ticks, log, plan, project: p });
  return out;
}

/** Prove that the connection works. Each proof is a run of the real game. */
export async function checkConnection(ws, { godot = null, ticks = 240, jobs = defaultJobs(), log = () => {}, plan = null, project = null } = {}) {
  const a = loadAdapter(ws);
  const proj = findProject(ws);
  godot = requireGodot(godot ?? resolveGodot(ws));
  // A prime distance: at a round tick such as 120, hidden counters ("every 5th day") would be in step by chance.
  const prime = (n) => { for (let i = 2; i * i <= n; i++) if (n % i === 0) return false; return n > 1; };
  let every = Math.max(2, Math.floor(ticks / 4));
  while (every > 2 && !prime(every)) every--;
  const mid = every * 3, t0 = Date.now(), made = [], steps = [];
  const add = (name, ok, text, extra = {}) => { steps.push({ proof: name, ok, text, ...extra }); return ok; };
  const rec = async (o) => { const r = await record(ws, { ticks, every, seed: 1, ephemeral: true, godot, ...o }); made.push(r.id); return r; };
  const own = a.scene === RUNNER && existsSync(join(proj, "addons", "kie_sim", "kie_runner.gd"));
  const differ = async (x, y) => {
    const k = x.snaps.findIndex((s, i) => s.hash !== y.snaps.find((q) => q.tick === s.tick)?.hash && y.snaps.some((q) => q.tick === s.tick) && i >= 0);
    if (k < 0) return null;
    const tick = x.snaps[k].tick, f = (t) => join(ws, ".kie", "chronos", t.id, `t${tick}.snapz`);
    let paths = [];
    if (own) paths = marked((await godotRun(godot, proj, [RUNNER, "--", "--kie-run=1", `--kie-diff=${f(x)}|${f(y)}`], 30000)).text, "KIE_DIFF") ?? [];
    if (!paths.length) { const v = x.snaps[k].vars, w = y.snaps.find((q) => q.tick === tick).vars; paths = Object.keys(v).filter((n) => v[n] !== w[n]).map((n) => `${n}: ${v[n]} -> ${w[n]}`); }
    return { tick, paths };
  };
  const result = () => {
    const ok = (n) => steps.find((s) => s.proof === n)?.ok === true;
    const ready = { run: ok("runs"), compare: ok("runs") && ok("same seed"), travel: ok("runs") && ok("same seed") && ok("restore") };
    const goal = a.failure ? null : 'a "failure" condition in .kie/twin.json', aims = a.objectives ? null : '"objectives" in .kie/twin.json', proofs = "the proofs above";
    const needs = { "kie balance": ready.compare ? aims : proofs, "kie causes": ready.travel ? goal : proofs, "kie futures": ready.travel ? (goal && aims ? `${goal} or ${aims}` : null) : proofs, "kie story": ready.travel ? goal : proofs };
    return { ok: ready.travel, proofs: steps, tools: Object.fromEntries(Object.entries(needs).map(([k, v]) => [k, v === null])), needs: Object.fromEntries(Object.entries(needs).filter(([, v]) => v)), seconds: +((Date.now() - t0) / 1000).toFixed(1) };
  };
  const hazards = () => { try { const p = project ?? readProject(proj); const src = plan?.candidate.script ?? /preload\("(res:\/\/[^"]+)"\)|load\("(res:\/\/[^"]+)"\)/.exec(readFileSync(join(proj, "kie", "adapter.gd"), "utf8"))?.slice(1).find(Boolean); let start = src; if (src?.endsWith(".tscn")) start = p.scripts.find((s) => p.scenes.find((x) => x.path === src)?.text.includes(`path="${s.path}"`))?.path; return start ? findHazards(p, start).hazards : []; } catch { return []; } };
  try {
    log("proof 1: it runs, and the same seed gives the same world");
    let A, B, C;
    try { [A, B, C] = await pool([() => rec({}), () => rec({}), () => rec({ seed: 2 })], Math.min(3, jobs)); } catch (e) { add("runs", false, e.message.split("\n")[0]); return { ...result(), hazards: hazards() }; }
    if (!A.snaps.length || A.end_tick - A.start_tick < ticks || A.errors.length) {
      add("runs", false, A.errors.length ? `the game reports errors: ${A.errors.slice(0, 3).join(" | ")}` : "the run did not finish");
      return { ...result(), hazards: hazards() };
    }
    const bytes = Math.max(...A.snaps.map((s) => s.bytes));
    // The same state twice in a row: the game has ended, or it waits for something.
    const still = A.snaps.findIndex((s, i) => i > 0 && s.hash === A.snaps[i - 1].hash);
    if (still > 0) steps.push({ proof: "keeps going", ok: null, text: `the world stops changing between tick ${still > 1 ? A.snaps[still - 2].tick : 0} and ${A.snaps[still - 1].tick}: the game is over by then, or it waits for a decision that step() in kie/adapter.gd must make` });
    // A world in which only a clock moves waits for a player.
    const clock = /(^|_)(day|days|tick|ticks|turn|turns|frame|time|age|month|year|abs_day)$/i, v0 = A.snaps[0].vars, v1 = A.snaps.at(-1).vars;
    const alive = Object.keys(v1).filter((n) => !clock.test(n) && v0[n] !== v1[n]);
    if (alive.length < 3) steps.push({ proof: "something happens", ok: null, text: `hardly anything changes in ${ticks} ticks (${alive.join(", ") || "only the clock"}): this game probably needs a player. Let step() in kie/adapter.gd play a little, with the game's own methods; variables you add there are settings too` });
    add("runs", true, `${ticks} ticks, ${A.snaps.length} snapshots of up to ${bytes > 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`}`);
    const d1 = await differ(A, B);
    if (!add("same seed", !d1, d1 ? `two runs with the same seed differ from tick ${d1.tick}` : "two runs with the same seed are identical", d1 ? { differs: d1.paths.slice(0, 10) } : {})) return { ...result(), hazards: hazards() };
    const d2 = await differ(A, C);
    steps.push({ proof: "other seed", ok: d2 ? true : null, text: d2 ? "another seed gives another world" : "another seed gives exactly the same world: repeats with other luck will not differ. If the game has random parts, pass seed_value on in start()" });

    log("proof 2: a saved world continues like the original");
    const R = await branch(ws, A.id, { at: mid, every, godot, ephemeral: true });
    made.push(R.id);
    const d3 = await differ(R, A);
    const at = d3 && (d3.tick === mid ? "right after loading" : `${d3.tick - mid} ticks after loading`);
    add("restore", !d3, d3 ? `a world restored at tick ${mid} is not the same ${at}` : `a world restored at tick ${mid} continues exactly like the original`, d3 ? { differs: d3.paths.slice(0, 10), hint: d3.tick === mid ? "These values are not restored. If they are rebuilt in code, keep them in variables of the simulation." : "Loading looked complete, but something that is not saved still matters: a static variable, a timer, a tween, or state in a native object." } : {});

    if (!d3) {
      log("proof 3: the settings do something");
      const list = autoLevers(a, {}).slice(0, 60);
      const base = R.snaps.at(-1).vars;
      const res = await pool(list.map((l) => async () => {
        const x = await branch(ws, A.id, { at: 0, params: l.change, every: ticks, godot, ephemeral: true });
        const v = x.snaps.at(-1)?.vars ?? {};
        const bad = x.errors.length > 0;
        removeTimeline(ws, x.id);
        return { l, bad, errors: x.errors, moved: Object.keys(v).filter((n) => n !== "tick" && n !== l.param && v[n] !== base[n]).length };
      }), jobs);
      const by = new Map();
      for (const r of res) { const e = by.get(r.l.param) ?? { moved: 0, bad: [] }; e.moved = Math.max(e.moved, r.moved); if (r.bad) e.bad.push(`${r.l.to}: ${r.errors[0]}`); by.set(r.l.param, e); }
      const works = [...by].filter(([, e]) => e.moved).map(([n]) => n), inert = [...by].filter(([, e]) => !e.moved && !e.bad.length).map(([n]) => n), broken = [...by].filter(([, e]) => e.bad.length);
      steps.push({ proof: "settings", ok: list.length === 0 ? null : works.length > 0, text: !list.length ? "no settings to change: add some under params in .kie/twin.json" : `${works.length} of ${by.size} settings change the game within ${ticks} ticks${works.length ? `: ${works.slice(0, 15).join(", ")}` : ""}`, ...(inert.length ? { no_effect: inert } : {}), ...(broken.length ? { errors: broken.map(([n, e]) => `${n} = ${e.bad[0]}`) } : {}) });
    }
    return { ...result(), hazards: hazards() };
  } finally {
    for (const id of made) removeTimeline(ws, id);
  }
}

export function renderConnect(r) {
  const L = [];
  if (!r.already) {
    if (r.candidate) L.push(`Found the game in ${r.candidate.script}: ${r.candidate.why.join(", ")}.`);
    if (r.other_candidates?.length) L.push(`Not it? Others: ${r.other_candidates.map((c) => `${c.script} (${c.method})`).join(", ")}. Choose with --sim ... --force`);
    if (r.files?.length) L.push(`Written: ${r.files.join(", ")}${r.addon?.added.length ? `, addons/kie_sim (${r.addon.added.length} files)` : ""}`);
    if (r.addon?.kept.length) L.push(`Kept your older or changed addon files: ${r.addon.kept.join(", ")} (--force replaces them)`);
    if (r.message) L.push(r.message);
    for (const e of r.errors ?? []) L.push(`  ERROR ${e}`);
    if (r.settings) L.push(`Settings it can change: ${r.settings.join(", ") || "none found"}`, `Results it watches: ${r.watch.slice(0, 20).join(", ")}${r.watch.length > 20 ? ` and ${r.watch.length - 20} more` : ""}${r.entities ? `; ${r.entities} places or units on the map` : ""}`);
  }
  const c = r.check;
  if (c) {
    L.push("", "Proofs:");
    for (const s of c.proofs) {
      L.push(`  ${s.ok === true ? "OK  " : s.ok === false ? "FAIL" : "NOTE"} ${s.text}`);
      for (const d of s.differs ?? []) L.push(`         ${d}`);
      if (s.hint) L.push(`         ${s.hint}`);
      if (s.no_effect) L.push(`         no effect: ${s.no_effect.join(", ")}`);
      for (const e of s.errors ?? []) L.push(`         breaks the game: ${e}`);
    }
    if (c.hazards.length) { L.push(c.ok ? "The proofs passed, but watch these places (they can matter later):" : "Look here first:"); for (const h of c.hazards.slice(0, 12)) L.push(`  ${h.where}  ${h.what}: ${h.fix}`); }
    L.push("", `Ready: ${Object.entries(c.tools).filter(([, v]) => v).map(([k]) => k).join(", ") || "nothing yet"}  (${c.seconds}s)`);
    for (const why of new Set(Object.values(c.needs))) L.push(`Still needs ${why}: ${Object.entries(c.needs).filter(([, v]) => v === why).map(([k]) => k).join(", ")}`);
  }
  if (r.please_check?.length) { L.push("Please look over:"); for (const x of r.please_check) L.push(`  - ${x}`); }
  return L.join("\n");
}
