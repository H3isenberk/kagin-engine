// kie connect: scanning, guesses, and connecting real games that know nothing about KIE.
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { FIXTURES, godotBinary, KIE_ROOT, tmp, writeFiles } from "./helpers/util.mjs";
import { ARENA, CITY, CLOCK, COLONY, HIDDEN, NESTED, STATIC } from "./helpers/connect-games.mjs";
import { assignedOutsideInit, findCandidates, mapArgs, parseScript, readProject, splitArgs } from "../src/connect/scan.mjs";
import { checkConnection, connect, guessGoals, guessRange, scriptErrors } from "../src/connect/connect.mjs";
import { findCauses, renderCauses } from "../src/causes/causes.mjs";
import { runFutures } from "../src/futures/futures.mjs";
import { runScenario } from "../src/sim/sim.mjs";
import { loadTrace } from "../src/world/trace.mjs";

const skip = godotBinary() ? false : "no KIE Godot build on this machine (set KIE_GODOT)";
function game(files) { const d = tmp("kie-connect-"); mkdirSync(join(d, ".git")); writeFiles(d, files); return d; }
const proof = (c, n) => c.proofs.find((p) => p.proof === n)?.ok;

test("scan: signatures, strings with brackets and comments are read correctly", () => {
  assert.deepEqual(splitArgs('a: int = 3, b := Vector2(1, 2), c := "x,)"'), ["a: int = 3", "b := Vector2(1, 2)", 'c := "x,)"']);
  const s = parseScript("res://a.gd", 'extends Node\nclass_name A\nstatic var n := 0\n@export_range(0, 5) var x: float = 2.0  # var y := 1\nfunc step(\n\tdelta: float,\n\tmode := "(") -> void:\n\tx += 1\n\tself.z = 3\n\trules["tax"] = 1\n\tif x == 3: pass\nfunc _init():\n\tq = 1\n');
  assert.deepEqual([s.class_name, s.extends, s.vars.n.static, s.vars.x.type, s.vars.y], ["A", "Node", true, "float", undefined]);
  assert.deepEqual(s.funcs.step.args.map((a) => a.name), ["delta", "mode"]);
  assert.deepEqual([...assignedOutsideInit(s)].sort(), ["rules.tax", "x", "z"], "comparisons and _init do not count");
});

test("scan: the whole is preferred to its part; constructor values come from the project's own calls", () => {
  const p = readProject(join(FIXTURES, "strategy_sim"));
  const c = findCandidates(p);
  const rank = (f) => c.findIndex((x) => x.script.endsWith(f));
  assert.ok(rank("sim/economy.gd") < rank("sim/province.gd") && rank("sim/economy.gd") >= 0);
  const m = mapArgs([{ name: "seed_value", type: "int" }, { name: "p_tax", type: "float" }, { name: "map", type: "MapData" }], [{ values: [["1"], [], []] }, { values: [["42"], ["0.2"], []] }], { tax: {} });
  assert.deepEqual(m.code, ["seed_value", 'float(params.get("tax", 0.2))', "null"]);
  assert.match(m.notes.join(), /"map" \(MapData\) is not known/);
});

test("guesses: ranges follow editor hints, goals follow names, engine noise is no error", () => {
  assert.deepEqual(guessRange(3, "integer", 1, "1,10"), { min: 1, max: 10, sure: true });
  assert.deepEqual([guessRange(0.2, "number"), guessRange(40, "integer"), guessRange(0, "number")], [{ min: 0, max: 1 }, { min: 0, max: 80 }, { min: 0, max: 1 }]);
  const g = guessGoals(["day", "riots", "crises", "total_population", "treasury"]);
  assert.deepEqual([g.failure, g.objectives], ["crises > 0", { riots: "min", crises: "min", total_population: "max", treasury: "max" }]);
  assert.deepEqual(scriptErrors("SCRIPT ERROR: Bad x\n   at: step (res://a.gd:7)\nERROR: 3 resources still in use at exit"), ["Bad x (a.gd:7)"]);
});

test("connect: nested objects, a node city and a self-running scene work without a single edit", { skip, timeout: 300000 }, async () => {
  const eco = game({});
  for (const f of ["project.godot", "sim/economy.gd", "sim/province.gd", "tests/test_economy.gd"]) { mkdirSync(join(eco, f, ".."), { recursive: true }); cpSync(join(FIXTURES, "strategy_sim", f), join(eco, f)); }
  const cityDir = game(CITY);
  const [e, c, a] = await Promise.all([connect(eco), connect(cityDir), connect(game(ARENA))]);
  for (const r of [e, c, a]) { assert.equal(r.check.ok, true, JSON.stringify(r.check.proofs)); assert.equal(proof(r.check, "settings"), true); }
  assert.deepEqual([c.candidate.method, a.candidate.kind], ["next_day", "frames"]);
  assert.ok(["rules.tax", "fire_days"].every((x) => c.settings.includes(x)) && !c.settings.includes("burnt"));
  assert.ok(e.check.tools["kie causes"] && e.watch.includes("total_population") && e.watch.includes("provinces_unrest"), "unrest is a result although it did not move yet");
  // A house keeps its name on the map when an earlier one burns down.
  const trace = loadTrace((await runScenario(cityDir, { name: "map", scene: "res://addons/kie_sim/kie_runner.tscn", frames: 90, fixed_fps: 60, seeds: [1], world: true })).world_traces[0]);
  const first = trace.entities.get("House0");
  assert.ok(first && new Set(first.snapshots.map(([, f]) => f.x)).size === 1 && typeof first.snapshots[0][1].y === "number");
  // A second call changes nothing; --force keeps a copy of edited files.
  const f = join(eco, "kie", "adapter.gd");
  writeFileSync(f, readFileSync(f, "utf8") + "# mine\n");
  assert.equal((await connect(eco, { check: false })).already, true);
  await assert.rejects(connect(eco, { sim: "sim/province.gd" }), /already connected/);
  await connect(eco, { force: true, check: false });
  assert.match(readFileSync(f + ".bak1", "utf8"), /# mine/);
});

test("connect: a simulation inside a scene, started by others, with deep values and statics", { skip, timeout: 300000 }, async () => {
  const d = game(NESTED);
  const [r, st] = await Promise.all([connect(d), connect(game(STATIC))]);
  assert.equal(st.check.ok, true, "static variables are saved: " + JSON.stringify(st.check.proofs));
  assert.equal(r.check.ok, true, JSON.stringify([r.errors, r.check.proofs]));
  const code = readFileSync(join(d, "kie", "adapter.gd"), "utf8"), twin = JSON.parse(readFileSync(join(d, ".kie", "twin.json"), "utf8"));
  assert.match(code, /open_scene\("res:\/\/main\.tscn", \^"Map\/World", seed_value\)/);
  assert.ok(!/sim\.setup\(/.test(code), "a signal of the game calls setup already");
  assert.ok(twin.params["treasury.purse.tax"] && twin.params["add:treasury.purse.money"], Object.keys(twin.params).join());
  assert.ok(twin.metrics.includes("treasury_purse_money") && twin.metrics.includes("storms"));
  assert.equal(proof(r.check, "other seed"), true, "the text seed in the autoload is planted");
  // A player written into the adapter is a setting, also after a restore.
  writeFileSync(join(d, "kie", "adapter.gd"), code.replace("func step() -> void:\n", "var style := \"idle\"\n\nfunc step() -> void:\n\tif style == \"greedy\":\n\t\tsim.treasury.purse.money += 5.0\n"));
  twin.params.style = { type: "enum", values: ["idle", "greedy"], default: "idle" };
  writeFileSync(join(d, ".kie", "twin.json"), JSON.stringify(twin));
  const f = await runFutures(d, { options: { greedy: { style: "greedy" } }, at: 20, ticks: 40, repeats: 4, objectives: { treasury_purse_money: "max" }, failure: "treasury_purse_money < 0" });
  assert.equal(f.options.find((o) => o.option === "greedy").metrics.treasury_purse_money.vs_nothing.verdict, "better");
});

test("connect: a game that does not compile is told so; an empty world is called empty", { skip, timeout: 120000 }, async () => {
  const broken = { ...CLOCK, "core/farm.gd": CLOCK["core/farm.gd"] + "func worth() -> int:\n\tif grain > 1:\n\t\treturn 1\n" };
  const still = { "project.godot": CLOCK["project.godot"], "core/empty.gd": "extends RefCounted\nvar gold := 5\nvar days := 0\nfunc next_day() -> void:\n\tdays += 1\n" };
  const [b, s] = await Promise.all([connect(game(broken)), connect(game(still))]);
  assert.equal(b.connected, false);
  assert.match(b.message, /game itself does not start.*core\/farm\.gd:/);
  assert.match(s.check.proofs.find((p) => p.proof === "something happens").text, /needs a player/);
});

test("connect: a new-game command, open decisions and stocks are understood; the colony's end is explained", { skip, timeout: 300000 }, async () => {
  const d = game(COLONY);
  const r = await connect(d, { ticks: 120 });
  assert.equal(r.check.ok, true, JSON.stringify(r.check.proofs));
  const code = readFileSync(join(d, "kie", "adapter.gd"), "utf8"), twin = JSON.parse(readFileSync(join(d, ".kie", "twin.json"), "utf8"));
  assert.match(code, /sim\.new_game\(str\(params\.get\("map", "coast"\)\), seed_value\)/);
  assert.match(code, /sim\.apply_choice\(choose\(sim\.pending_event, CEvents\.available_choices\(sim, sim\.pending_event\)\)\)/);
  assert.deepEqual(twin.params.map, { type: "enum", values: ["coast", "hills"], default: "coast", structural: true }, "both maps are found through the callers");
  assert.deepEqual([twin.params["add:stocks.food"].kind, twin.params["add:stocks.food"].default], ["help", 0]);
  assert.equal(twin.failure, "people_alive <= 0", "a date such as born_day is no goal; people come before goods");
  const c = await findCauses(d, { seed: 1, params: { decisions: "last" }, ticks: 3000, every: 40, top: 1 });
  assert.equal(c.replay.valid, true);
  const by = (l) => c.levers.find((x) => x.label === l)?.outcome;
  assert.equal(by("decisions last -> first"), "avoided", renderCauses(c));
  assert.ok(["inert", "unchanged"].includes(by("died_secretly 0 -> 10")), "a variable nobody reads is not a cause");
  assert.ok(c.levers.some((l) => l.label.startsWith("+") && l.kind === "help"));
  assert.equal(c.failure.vars.people_count, 4, "the failure reports all variables, not only those of the condition");
});

test("causes: a change that crashes the game is reported as that, never as a rescue", { skip, timeout: 120000 }, async () => {
  const d = game({ "project.godot": 'config_version=5\n[application]\nconfig/name="Fragile"\n', "sim/mill.gd": "extends RefCounted\nvar grain := 100.0\nvar workers := 5\nvar shifts := 2\nvar days := 0\nfunc step() -> void:\n\tdays += 1\n\tvar load_each: int = 10 / (8 - workers) if workers < 8 else [][0]\n\tgrain -= load_each * shifts\n" });
  await connect(d, { check: false });
  const c = await findCauses(d, { condition: "grain <= 0", ticks: 200, every: 4, top: 1 });
  const by = (l) => c.levers.find((x) => x.label === l);
  assert.equal(by("workers 5 -> 10").outcome, "broken", renderCauses(c));
  assert.match(by("workers 5 -> 10").errors[0], /SCRIPT ERROR/);
  assert.equal(by("shifts 2 -> 0").outcome, "avoided");
  assert.equal(c.details[0].param, "shifts");
  assert.match(renderCauses(c), /BREAKS THE GAME {2}workers 5 -> 10/);
});

test("state: differences are named by key, and a changed order is called that", { skip, timeout: 60000 }, () => {
  const d = game({ "project.godot": "config_version=5\n", "w.gd": "extends RefCounted\nvar a := {}\n" });
  mkdirSync(join(d, "addons", "kie_sim"), { recursive: true });
  cpSync(join(KIE_ROOT, "engine", "addons", "kie_sim", "kie_state.gd"), join(d, "addons", "kie_sim", "kie_state.gd"));
  writeFiles(d, { "t.gd": 'extends SceneTree\nconst K := preload("res://addons/kie_sim/kie_state.gd")\nconst W := preload("res://w.gd")\nfunc of(x: Dictionary) -> Dictionary:\n\tvar w := W.new()\n\tw.a = x\n\treturn K.capture([w])\nfunc _init() -> void:\n\tprint("R ", JSON.stringify([K.diff(of({"x": 1, "y": 2}), of({"y": 2, "x": 1})), K.diff(of({"x": 1, "y": 2}), of({"x": 1, "y": 3})), K.diff(of({"x": 1}), of({"z": 1})), K.diff(of({"x": 1}), of({"x": 1}))]))\n\tquit()\n' });
  const out = execFileSync(godotBinary(), ["--headless", "--path", d, "-s", "t.gd"], { encoding: "utf8", timeout: 30000 });
  const [order, value, missing, same] = JSON.parse(/^R (.*)$/m.exec(out)[1]);
  assert.deepEqual([order.length, value, same], [1, ['a["y"]: 2 -> 3'], []]);
  assert.match(order[0], /another order/);
  assert.match(missing[0], /is missing/);
});

test("connect: faults are refused and named, not papered over", { skip, timeout: 300000 }, async () => {
  const broken = game({ "project.godot": 'config_version=5\n[application]\nconfig/name="x"\n', "sim/w.gd": "extends RefCounted\nvar a := 1\nvar b := 1.0\nfunc _init(map: Node) -> void:\n\ta = map.get_child_count()\nfunc tick() -> void:\n\ta += 1\n" });
  const [clock, hidden, bad, none] = await Promise.all([connect(game(CLOCK)), connect(game(HIDDEN)), connect(broken), connect(game({ "project.godot": "config_version=5\n" }))]);
  assert.equal(proof(clock.check, "same seed"), false);
  assert.match(clock.check.proofs.find((p) => p.proof === "same seed").differs[0], /^grain: /);
  assert.ok(clock.check.hazards.some((h) => h.where === "core/farm.gd:9" && /clock/.test(h.what)));
  assert.equal(proof(hidden.check, "restore"), false);
  assert.match(JSON.stringify(hidden.check.proofs), /AStar|not saved|still matters/);
  assert.equal(Object.values(hidden.check.tools).some(Boolean), false, "no tool is offered on a connection that failed");
  assert.equal(bad.connected, false);
  assert.ok(bad.errors.some((x) => /sim\/w\.gd:5/.test(x)), JSON.stringify(bad.errors));
  assert.ok(!existsSync(join(broken, ".kie", "twin.json")), "no settings are written for a game that did not run");
  assert.equal(none.connected, false);
});

test("connect: the automatic connection finds what the hand-written one finds", { skip, timeout: 300000 }, async () => {
  const d = game({});
  cpSync(join(FIXTURES, "strategy_sim", "project.godot"), join(d, "project.godot"));
  mkdirSync(join(d, "sim"));
  mkdirSync(join(d, "addons", "kie_sim"), { recursive: true });
  cpSync(join(FIXTURES, "strategy_sim", "addons", "kie_sim", "kie_world.gd"), join(d, "addons", "kie_sim", "kie_world.gd"));
  for (const f of ["realm.gd", "players.gd"]) writeFileSync(join(d, "sim", f), readFileSync(join(FIXTURES, "strategy_sim", "sim", "realm", f), "utf8").replaceAll("res://sim/realm/", "res://sim/"));
  await connect(d, { check: false });
  const auto = await findCauses(d, { condition: "crises > 0", seed: 3, params: { "p.drought_chance": 0.02 }, levers: ["p.drought_chance"], top: 1 });
  assert.deepEqual([auto.failure.tick, auto.replay.valid], [633, true]);
  assert.deepEqual([auto.details[0].smallest_change.value, auto.details[0].smallest_change.not_enough], [0.015, 0.0153125]);
  assert.deepEqual([auto.details[0].last_chance.still_works_at, auto.details[0].last_chance.too_late_at], [480, 510]);
  const again = await checkConnection(d, { ticks: 60 });
  assert.equal(again.ok, true);
});
