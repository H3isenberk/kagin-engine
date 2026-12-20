// Cause Finder, Parallel Futures, Balance Hunter, Economy X-ray, Story Report, nested projects.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRepo, godotBinary, mcpClient, tmp, writeFiles } from "./helpers/util.mjs";
import { autoLevers, midpoint, sweepLevels } from "../src/causes/levers.mjs";
import { findCauses, foldChain, renderCauses } from "../src/causes/causes.mjs";
import { parseCondition, runFutures, wilson } from "../src/futures/futures.mjs";
import { huntBalance } from "../src/balance/balance.mjs";
import { loadTrace } from "../src/world/trace.mjs";
import { renderXray, xray } from "../src/xray/xray.mjs";
import { renderReport } from "../src/report/report.mjs";
import { tellStory } from "../src/report/story.mjs";
import { findProject, findWorkspace } from "../src/project.mjs";
import { listTimelines } from "../src/chronos/chronos.mjs";
import { requireGodot, resolveGodot, runScenario } from "../src/sim/sim.mjs";

const skip = godotBinary() ? false : "no KIE Godot build on this machine (set KIE_GODOT)";
const ADAPTER = { params: { size: { type: "integer", min: 1, max: 9, structural: true }, tax: { type: "number", min: 0, max: 1, default: 0.2 }, store: { type: "boolean", default: true }, rain: { type: "number", min: 0, max: 1, default: 0, kind: "world" }, mode: { type: "enum", values: ["a", "b", "c"], default: "a" } } };

test("levers: bounds, flips and enum values; structural and current values are left out", () => {
  const l = autoLevers(ADAPTER, { tax: 0 });
  assert.deepEqual(l.map((x) => [x.param, x.from, x.to]), [["tax", 0, 1], ["store", true, false], ["rain", 0, 1], ["mode", "a", "b"], ["mode", "a", "c"]]);
  assert.equal(l.find((x) => x.param === "rain").kind, "world");
  assert.deepEqual(sweepLevels(ADAPTER.params.tax, 3), [0, 0.5, 1]);
  assert.deepEqual(sweepLevels({ type: "integer", min: 0, max: 2 }, 5), [0, 1, 2], "integers do not repeat");
  assert.equal(midpoint(1, 2, { type: "integer" }), 2);
});

test("conditions are data, never code; intervals are honest for 0 of n", () => {
  const c = parseCondition("crises > 0 or population < 1000 and food <= 5");
  assert.deepEqual(c.metrics, ["crises", "population", "food"]);
  assert.equal(c.test({ crises: 0, population: 500, food: 5 }), true);
  assert.equal(c.test({ crises: 0, population: 500, food: 6 }), false);
  assert.throws(() => c.test({ crises: 0 }), /no metric "population"/);
  for (const bad of ["process.exit(1)", "crises", "crises > x", "a.b > 1", ""]) assert.throws(() => parseCondition(bad), /Cannot read/);
  assert.ok(wilson(0, 24)[1] > 0.1 && wilson(0, 24)[0] === 0 && wilson(24, 24)[1] === 1);
});

test("x-ray: sources, sinks, a full route, a circle and what runs dry, from a hand-made trace", () => {
  const f = join(tmp(), "t.jsonl"), L = [];
  let id = 0;
  const tr = (t, from, to, amount) => L.push({ r: "transfer", id: ++id, t, type: "transfer", sys: "trade", res: "food", amount, from, to });
  for (let t = 0; t < 20; t++) { tr(t, "farm", "town", 10); tr(t, "town", "port", 4); tr(t, "port", "town", 1 + (t % 5)); tr(t, "town", "army", 2); L.push({ r: "series", t, name: "food", v: 40 - 2 * t }); L.push({ r: "series", t, name: "mood", v: t < 5 ? 1 : 0 }); }
  L.push({ r: "entity", t: 0, id: "army", kind: "unit", f: { food: 3 } }, { r: "entity", t: 10, id: "army", kind: "unit", f: { food: 0 } }, { r: "end", dropped: 0 });
  writeFileSync(f, L.map((x) => JSON.stringify(x)).join("\n"));
  const x = xray(loadTrace(f)), r = x.resources.food, role = (n) => r.nodes.find((k) => k.id === n);
  assert.deepEqual([role("farm").role, role("farm").net, role("army").role, role("army").net], ["source", -200, "sink", 40]);
  assert.ok(r.full_routes.some((z) => z.from === "farm" && z.to === "town" && z.capacity === 10 && z.at_capacity === 1));
  assert.ok(!r.full_routes.some((z) => z.from === "port"), "a varying route is not full");
  assert.deepEqual(r.circles.map((c) => c.between), [["port", "town"]]);
  assert.deepEqual(x.first_to_run_dry.map((d) => [d.where, d.name, d.tick]), [["army", "food", 10]], "mood is not a stock, so it does not run dry");
  assert.deepEqual([x.runway[0].series, x.runway[0].ticks_left], ["food", 1]);
  assert.match(renderXray(x), /FULL ROUTE farm -> town/);
});

test("report: one file, no network, and names from a trace cannot become markup", () => {
  const f = join(tmp(), "t.jsonl"), evil = '</script><img src=x onerror=alert(1)>';
  writeFileSync(f, [{ r: "event", id: 1, t: 1, type: evil, sys: "s", data: { entity: evil } }, { r: "series", t: 0, name: evil, v: 1 }, { r: "series", t: 2, name: evil, v: 2 }].map((x) => JSON.stringify(x)).join("\n"));
  const html = renderReport({ title: evil, trace: loadTrace(f) });
  assert.ok(!html.includes(evil) && !html.includes("<img"));
  assert.equal(html.match(/<\/script>/g).length, 1);
  assert.match(html, /default-src 'none'/);
  assert.ok(!/(src|href)=["']?https?:/.test(html) && !/innerHTML/.test(html));
  assert.ok(!html.includes("/*KIE_DATA*/"));
  assert.deepEqual(foldChain([{ type: "a", t: 1 }, { type: "a", t: 4 }, { type: "b", t: 5 }]).map((c) => [c.type, c.from, c.to, c.count]), [["a", 1, 4, 2], ["b", 5, 5, 1]]);
});

test("a missing Godot is named with advice; a macOS app bundle is accepted", () => {
  assert.throws(() => requireGodot("/no/such/godot"), /Set KIE_GODOT/);
  assert.throws(() => requireGodot("no-such-godot-program"), /Set KIE_GODOT/);
  assert.equal(requireGodot(process.execPath), process.execPath);
  const before = process.env.KIE_GODOT;
  process.env.KIE_GODOT = "/Applications/Godot.app";
  try { assert.equal(resolveGodot("."), "/Applications/Godot.app/Contents/MacOS/Godot"); }
  finally { if (before === undefined) delete process.env.KIE_GODOT; else process.env.KIE_GODOT = before; }
});

test("a game in a subfolder of a repository uses its own .kie/; the data folder in the home directory is not a workspace", () => {
  const dir = tmp("ws-");
  writeFiles(dir, { ".git/HEAD": "", "games/a/project.godot": "", "games/a/.kie/twin.json": "{}", "games/a/sim/x.gd": "", "games/b/project.godot": "" });
  assert.equal(findWorkspace(join(dir, "games/a")), join(dir, "games/a"));
  assert.equal(findWorkspace(join(dir, "games/a/sim")), join(dir, "games/a"));
  assert.equal(findWorkspace(join(dir, "games/b")), dir, "no .kie/ of its own: the repository");
  const home = tmp("home-");
  writeFiles(home, { ".kie/skills/x": "", "game/project.godot": "" });
  const before = process.env.KIE_HOME;
  process.env.KIE_HOME = join(home, ".kie");
  try { assert.equal(findWorkspace(join(home, "game")), join(home, "game")); }
  finally { if (before === undefined) delete process.env.KIE_HOME; else process.env.KIE_HOME = before; }
});

test("a game in a subfolder is found from the repository root; two candidates are not guessed at", () => {
  const dir = tmp();
  writeFiles(dir, { "game/project.godot": "", "docs/x.md": "", ".hidden/project.godot": "" });
  mkdirSync(join(dir, ".git"));
  assert.equal(findProject(dir), join(dir, "game"));
  assert.equal(findProject(join(dir, "game")), join(dir, "game"));
  assert.equal(findWorkspace(dir), dir);
  assert.equal(findProject(join(dir, "docs")), null, "only direct subfolders of the start");
  writeFiles(dir, { "tools/project.godot": "" });
  assert.equal(findProject(dir), null);
});

test("cause finder on the realm: the failure is explained, checked and agrees with a plain replay", { skip, timeout: 300000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const r = await findCauses(repo, { seed: 3, params: { drought_chance: 0.02 }, verify_seeds: [11, 12], top: 2 });
  assert.equal(r.condition, "crises > 0", "the failure comes from the adapter");
  assert.deepEqual([r.failure.tick, r.replay.valid], [633, true]);
  const out = (label) => r.levers.find((l) => l.label === label)?.outcome;
  assert.equal(out("drought_chance 0.02 -> 0"), "avoided");
  assert.equal(out("policy council -> conservative"), "delayed");
  assert.equal(out("granary true -> false"), "earlier");
  assert.equal(out("treasury_target 400 -> 0"), "inert");
  assert.ok(!r.levers.some((l) => l.param === "provinces"), "structural parameters are not levers");
  const d = r.details.find((x) => x.param === "drought_chance");
  assert.ok(d.smallest_change.value < d.smallest_change.not_enough && d.smallest_change.not_enough <= 0.02);
  assert.ok(d.last_chance.still_works_at < d.last_chance.too_late_at && d.last_chance.too_late_at < 633);
  const o = r.other_seeds.find((x) => x.param === "drought_chance");
  assert.deepEqual([o.baseline_failures, o.changed_failures], [2, 0]);
  assert.match(renderCauses(r), /Last chance/);
  assert.equal(listTimelines(repo).length, 1, "probe timelines are removed");
  const none = await findCauses(repo, { seed: 3, params: { drought_chance: 0 }, ticks: 200 });
  assert.equal(none.found, false);
  await assert.rejects(findCauses(repo, { levers: ["nope"] }), /unknown lever/);
});

test("futures: same luck for every option, reproducible, and no effect is called no effect", { skip, timeout: 300000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const opt = { seed: 3, params: { drought_chance: 0.008 }, at: 300, ticks: 600, repeats: 8, options: { "no granary": { granary: false }, same: { drought_length: 45 } } };
  const a = await runFutures(repo, opt), b = await runFutures(repo, { ...opt, jobs: 2 });
  const strip = (r) => r.options.map((o) => [o.option, o.failures, o.metrics]);
  assert.deepEqual(strip(a), strip(b), "a rerun with other parallelism gives the same numbers");
  const of = (n) => a.options.find((o) => o.option === n);
  assert.equal(of("same").changed_nothing, true);
  assert.equal(of("no granary").metrics.deaths.vs_nothing.verdict, "worse");
  assert.equal(of("no granary").metrics.treasury.vs_nothing.verdict, "better");
  await assert.rejects(runFutures(repo, { options: { x: { provinces: 4 } } }), /defines the world/);
  await assert.rejects(runFutures(repo, { options: { x: { tax_rate: 9 } } }), /above/);
  await assert.rejects(runFutures(repo, { options: {} }), /needs options/);
});

test("balance hunter: a free upgrade, a cliff and hopeless settings are flagged", { skip, timeout: 300000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const r = await huntBalance(repo, { seeds: [1, 2], params: { drought_chance: 0.006 }, only: ["transport_capacity", "tax_rate"] });
  const has = (kind, setting) => r.findings.some((f) => f.kind === kind && f.setting === setting);
  assert.ok(has("no-tradeoff", "transport_capacity"));
  assert.ok(has("cliff", "tax_rate") && has("hopeless", "tax_rate"));
  assert.ok(!has("no-tradeoff", "tax_rate"), "taxes trade money against peace");
});

test("parallel runs never share a result file; a story and the agent tools work end to end", { skip, timeout: 300000 }, async () => {
  const repo = fixtureRepo("strategy_sim");
  const small = { name: "same", scene: "res://sim/realm/realm_runner.tscn", frames: 30, seeds: [1] };
  const files = (await Promise.all([1, 2, 3, 4].map(() => runScenario(repo, small)))).map((r) => r.result_file);
  assert.equal(new Set(files).size, 4);
  const s = await tellStory(repo, { seed: 3, params: { drought_chance: 0.02 }, repeats: 4, top: 1 });
  assert.ok(existsSync(s.file) && readFileSync(s.file, "utf8").includes("KIE Story Report"));
  assert.ok(s.futures.options.every((o) => !Object.keys(o.change).some((k) => k.startsWith("drought"))), "luck is not offered as a choice");
  const trace = join(".kie", "sim", "world", readdirSync(join(repo, ".kie", "sim", "world"))[0]);
  const c = mcpClient(repo);
  try {
    const x = await c.call("kie_xray", { trace });
    assert.equal(x.isError, false, x.text);
    assert.ok(JSON.parse(x.text).resources.food);
    assert.equal((await c.call("kie_xray", { trace: "../../etc/hosts" })).isError, true);
    const f = await c.call("kie_futures", { options: { open: { granary: false } }, at: 60, ticks: 60, repeats: 2 });
    assert.equal(f.isError, false, f.text);
  } finally { c.close(); }
});
