// Context Compiler v4: levels of detail, provenance signals and the symbol line fix.
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { compileContext, prepare, rank } from "../src/context/compiler.mjs";
import { buildIndex } from "../src/context/index.mjs";
import { extractSymbols } from "../src/context/languages.mjs";
import { coChanged, loadHistory } from "../src/context/history.mjs";

const repo = resolve(import.meta.dirname, "../../..");

test("symbol lines point at the declaration, not at blank lines before it", () => {
  const s = extractSymbols("javascript", "const a = 1;\n\n\nexport function foo() {}\n\nclass Bar {}\n");
  assert.deepEqual(s.map((x) => [x.name, x.line]), [["foo", 4], ["Bar", 6]]);
});

test("v4 pack: code for the best files, signatures for the next, inside the budget, with signals", () => {
  const { index } = buildIndex(repo);
  const prep = prepare(index);
  const task = "adaptive kernel cohort conservation when a household dies out";
  const pack = compileContext(repo, task, { budget: 4000, prep, reindex: false, memory: false });
  assert.equal(pack.engine, "v4");
  assert.ok(pack.used_tokens_estimated <= 4000);
  const content = pack.items.filter((i) => i.level >= 2), idx = pack.items.filter((i) => i.kind === "index");
  assert.equal(content[0].path, "tools/kie/src/adaptive/kernel.mjs");
  assert.ok(content[0].signals.lexical > 0 && "passage" in content[0].signals);
  assert.ok(idx.length > 0 && idx.every((i) => i.level === 1 && i.expand.path === i.path && i.tokens_estimated < 200));
  // The previous engine is still selectable and has no index tier.
  const v3 = compileContext(repo, task, { budget: 4000, prep, reindex: false, memory: false, engine: "v3" });
  assert.ok(v3.items.every((i) => i.kind !== "index"));
  // Deterministic.
  assert.deepEqual(rank(prep, repo, task).sorted.map((c) => c.path), rank(prep, repo, task).sorted.map((c) => c.path));
});

test("history: co-change strengths are bounded and absent history is tolerated", () => {
  const h = loadHistory(repo, { cache: false });
  if (h) for (const [p] of [...h.co].slice(0, 20)) for (const c of coChanged(h, p)) assert.ok(c.strength > 0 && c.strength <= 1);
  assert.deepEqual(coChanged(null, "x"), []);
  assert.equal(loadHistory("/nonexistent-kie-folder"), null);
});

test("expand: symbol span, whole file with neighbours, history level; refuses files outside the index", async () => {
  const { expandContext, architectureMap } = await import("../src/context/compiler.mjs");
  const { index } = buildIndex(repo);
  const prep = prepare(index);
  const p = "tools/kie/src/adaptive/kernel.mjs";
  const l2 = expandContext(repo, { path: p, symbol: "roundStochastic" }, { prep });
  assert.match(l2.content, /function roundStochastic/);
  assert.ok(l2.tokens_estimated < 400);
  const l3 = expandContext(repo, { path: "tools/kie/src/metrics.mjs", level: 3 }, { prep });
  assert.match(l3.content, /FILE tools\/kie\/src\/metrics\.mjs/);
  assert.match(l3.content, /IMPORTED BY/);
  const big = expandContext(repo, { path: p, level: 3, budget: 1500 }, { prep });
  assert.ok(big.truncated && big.tokens_estimated <= 1500 && /OUTLINE/.test(big.content));
  const l4 = expandContext(repo, { path: p, level: 4, budget: 6000 }, { prep });
  assert.ok(l4.tokens_estimated <= 6000);
  for (const bad of ["../../etc/passwd", "/etc/passwd", "nope.mjs", ""]) assert.throws(() => expandContext(repo, { path: bad }, { prep }), /not an indexed file/);
  const map = architectureMap(prep, { budget: 600 });
  assert.ok(map.tokens_estimated <= 620 && /tools\/kie/.test(map.content) && map.modules > 3);
});
