// Unit tests: context compiler, rules, knowledge, skills, observatory, tar safety.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compileContext, renderPack } from "../src/context/compiler.mjs";
import { buildGraph, buildIndex } from "../src/context/index.mjs";
import { addKnowledge, readHistory, reconfirmKnowledge, searchKnowledge } from "../src/knowledge/knowledge.mjs";
import { report } from "../src/observatory/observatory.mjs";
import { checkRules, globToRegExp } from "../src/rules/rules.mjs";
import * as skills from "../src/skills/skills.mjs";
import { packTarGz, unpackTarGz } from "../src/skills/tar.mjs";
import { fixtureRepo, git, tmp, writeFiles } from "./helpers/util.mjs";

test("index finds GDScript and C++ symbols and the import graph", () => {
  const repo = fixtureRepo("strategy_sim");
  const { index, stats } = buildIndex(repo);
  assert.ok(stats.files >= 10);
  const core = index.files["native/src/sim_core.h"];
  assert.ok(core.sym.some(([n]) => n === "SimCore"), "C++ class indexed");
  assert.ok(index.files["sim/economy.gd"].sym.some(([n]) => n === "total_population"));
  const g = buildGraph(index);
  assert.ok(g.deps.get("sim/economy.gd")?.has("sim/province.gd"), "preload edge");
  assert.ok(g.deps.get("native/src/sim_core.cpp")?.has("native/src/sim_core.h"), "include edge");
  // Incremental: nothing changed, nothing re-indexed.
  assert.equal(buildIndex(repo).stats.indexed, 0);
});

test("context pack is budgeted, explains itself and dedupes per session", () => {
  const repo = fixtureRepo("strategy_sim");
  const pack = compileContext(repo, "Province unrest grows too fast when tax_rate is high", { budget: 2500 });
  assert.ok(pack.used_tokens_estimated <= 2500);
  assert.ok(pack.items.some((i) => i.path === "sim/province.gd"), "the file that owns unrest is included");
  assert.ok(pack.items.every((i) => i.reason));
  assert.ok(pack.items.some((i) => i.kind === "rules"), "constitution always included");
  const a = compileContext(repo, "economy treasury taxes", { budget: 3000, session: "s1" });
  const b = compileContext(repo, "economy treasury taxes", { budget: 3000, session: "s1" });
  assert.ok(b.used_tokens_estimated < a.used_tokens_estimated, "second call in the same session sends references, not content");
  assert.match(renderPack(a), /KIE context pack/);
});

test("constitution rules catch determinism and layering violations", () => {
  const repo = fixtureRepo("strategy_sim");
  assert.equal(checkRules(repo).errors, 0);
  writeFiles(repo, {
    "sim/weather.gd": 'extends RefCounted\nconst L := preload("res://ui/treasury_label.gd")\nfunc roll():\n\treturn randf()\n',
    "addons/kie_sim/kie_sim.gd": "# edited\n",
  });
  const r = checkRules(repo, { changed: true });
  const ids = new Set(r.violations.map((v) => v.rule));
  assert.ok(ids.has("sim-no-ui"), "sim -> ui dependency");
  assert.ok(ids.has("sim-seeded-rng"), "global randf");
  assert.ok(ids.has("vendored-addon"), "protected path");
  assert.ok(r.errors >= 3);
  assert.ok(globToRegExp("sim/{economy,province}.gd").test("sim/economy.gd"));
});

test("knowledge goes stale when linked files change, and can be reconfirmed", () => {
  const repo = fixtureRepo("strategy_sim");
  const e = addKnowledge(repo, { kind: "mechanic", title: "Unrest from taxes", body: "Unrest rises when tax_rate exceeds 0.15.", files: ["sim/province.gd"] });
  assert.equal(searchKnowledge(repo, "tax unrest")[0].status, "current");
  writeFileSync(join(repo, "sim/province.gd"), readFileSync(join(repo, "sim/province.gd"), "utf8") + "\n# changed\n");
  assert.match(searchKnowledge(repo, "tax unrest")[0].status, /^STALE/);
  reconfirmKnowledge(repo, e.id);
  assert.equal(searchKnowledge(repo, "tax unrest")[0].status, "current");
  assert.ok(readHistory(repo, { kind: "knowledge" }).length >= 1);
});

test("skills: scaffold, validate, pack, install with integrity, trust gate, load, remove", () => {
  const home = tmp();
  process.env.KIE_HOME = home;
  try {
    const dir = join(tmp(), "demo-skill");
    skills.newSkill(dir, "demo-skill");
    const m = JSON.parse(readFileSync(join(dir, "kieskill.json"), "utf8"));
    m.keywords = ["economy", "taxes"];
    m.tests = [{ task: "balance the economy taxes", expect_activate: true }, { task: "draw a sprite", expect_activate: false }];
    writeFileSync(join(dir, "kieskill.json"), JSON.stringify(m));
    const t = skills.testSkill(dir);
    assert.ok(t.valid && t.passed, JSON.stringify(t));

    const out = tmp();
    const { file } = skills.packSkill(dir, out);
    const inst = skills.installSkill(file);
    assert.equal(inst.name, "demo-skill");
    const ws = fixtureRepo("strategy_sim");
    assert.equal(skills.suggestSkills(ws, "tune taxes in the economy")[0].name, "demo-skill");
    assert.match(skills.loadSkill(ws, "demo-skill"), /When to use this skill/);

    // Tampered package is refused.
    const files = unpackTarGz(readFileSync(file));
    files.find((f) => f.path === "SKILL.md").data = Buffer.from("# evil\n");
    writeFileSync(join(out, "bad.kieskill"), packTarGz(files));
    assert.throws(() => skills.installSkill(join(out, "bad.kieskill")), /Integrity/);

    // A skill with executable tools needs explicit trust.
    m.name = "exec-skill";
    m.permissions = { ...m.permissions, exec: true };
    m.tools = [{ name: "run_it", command: ["node", "x.mjs"] }];
    writeFileSync(join(dir, "kieskill.json"), JSON.stringify(m));
    assert.throws(() => skills.installSkill(dir), /--trust/);
    assert.equal(skills.installSkill(dir, { trust: true }).name, "exec-skill");

    assert.deepEqual(skills.removeSkill("demo-skill"), { removed: "demo-skill" });
    assert.ok(!skills.listSkills(ws).some((s) => s.name === "demo-skill"));
    assert.ok(skills.satisfies("1.4.2", "^1.2.0") && !skills.satisfies("2.0.0", "^1.2.0"));
  } finally {
    delete process.env.KIE_HOME;
  }
});

test("tar reader refuses paths that escape the install folder", () => {
  const bad = packTarGz([{ path: "../escape.txt", data: Buffer.from("x") }]);
  assert.throws(() => unpackTarGz(bad));
});

test("token observatory reads provider logs without double counting", () => {
  const home = tmp();
  const ws = join(tmp(), "proj");
  mkdirSync(ws);
  const slug = ws.replace(/[^A-Za-z0-9]/g, "-");
  const dir = join(home, ".claude", "projects", slug);
  mkdirSync(dir, { recursive: true });
  const msg = (id, req, read) => JSON.stringify({ type: "assistant", cwd: ws, timestamp: "2026-12-01T00:00:00Z", requestId: req, message: { id, usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 }, content: read ? [{ type: "tool_use", name: "Read", input: { file_path: read } }] : [] } });
  // The same message id appears twice (streamed content blocks): counted once.
  writeFileSync(join(dir, "s1.jsonl"), [msg("m1", "r1", "/a.gd"), msg("m1", "r1"), msg("m2", "r2", "/a.gd")].join("\n"));
  const r = report(ws, { home });
  assert.equal(r.providers.claude.requests, 2);
  assert.equal(r.providers.claude.input, 200);
  assert.equal(r.providers.claude.cache_read, 1800);
  assert.equal(r.providers.claude.repeated_file_reads, 1);
  assert.equal(r.cache_hit_ratio, 0.9);
});

test("every bundled skill validates and passes its activation tests", async () => {
  const { readdirSync } = await import("node:fs");
  const { KIE_ROOT } = await import("./helpers/util.mjs");
  const dir = join(KIE_ROOT, "skills");
  const names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  assert.ok(names.length >= 7);
  for (const n of names) {
    const r = skills.testSkill(join(dir, n));
    assert.ok(r.valid, `${n}: ${r.errors.join("; ")}`);
    assert.ok(r.passed, `${n}: ${JSON.stringify(r.tests.filter((t) => !t.pass))}`);
    assert.ok(r.instruction_tokens_estimated > 300, `${n} is not a placeholder`);
  }
});
