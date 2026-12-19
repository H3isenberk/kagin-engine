// Mutation testing for the Blender bridge's Node code. Not part of `npm test`.
//
//   node test/helpers/mutation.mjs [--seed 1] [--count 120] [--jobs 4] [--files assets.mjs,gltf.mjs]
//
// Each mutant is one small change (a flipped comparison, a removed negation, a dropped throw, a
// changed constant) applied to a COPY of tools/kie in a temp folder; the Blender test files run
// against it. A mutant that no test notices ("survived") points at behaviour no test pins down.
// Set KIE_TEST_BLENDER (and KIE_TEST_GODOT) to include the end-to-end tests; without them only the
// unit tests judge the mutants, so code that needs a real Blender shows up as survivors.
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const KIE_TOOL = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { values } = parseArgs({ options: { seed: { type: "string", default: "1" }, count: { type: "string", default: "120" }, jobs: { type: "string", default: "4" }, files: { type: "string", default: "assets.mjs,blender.mjs,gltf.mjs" }, json: { type: "boolean" } } });
const TESTS = ["test/blender.test.mjs", "test/blender-assets.test.mjs", "test/blender-hardening.test.mjs"];

// Operators: [name, regex, replacement]. Applied to code only (comments and strings are masked).
const OPS = [
  ["=== to !==", /===/g, "!=="],
  ["!== to ===", /!==/g, "==="],
  ["&& to ||", /&&/g, "||"],
  ["|| to &&", /\|\|/g, "&&"],
  ["< to <=", /(?<![<=!-])<(?![<=/a-zA-Z!])/g, "<="],
  ["> to >=", /(?<![>=-])>(?![>=])/g, ">="],
  ["<= to <", /<=/g, "<"],
  [">= to >", /(?<!=)>=/g, ">"],
  ["drop !", /!(?=[a-zA-Z_(])/g, ""],
  ["true to false", /\btrue\b/g, "false"],
  ["false to true", /\bfalse\b/g, "true"],
  ["drop throw", /\bthrow new Error\(/g, "void new Error("],
  ["+ to -", /(?<=[\w)\]] )\+(?= [\w(])/g, "-"],
  ["number + 1", /(?<![\w.#x])([1-9]\d*)(?![\w.])/g, (m) => String(Number(m) + 1)],
  ["?? to &&", /\?\?(?!=)/g, "&&"],
];

/** Replace comments, strings, template literals and regex literals with spaces of equal length. */
function mask(src) {
  const out = src.split("");
  const blank = (a, b) => {
    for (let i = a; i < b; i++) if (out[i] !== "\n") out[i] = " ";
  };
  let i = 0;
  let prevSig = "";
  while (i < src.length) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      const e = src.indexOf("\n", i);
      blank(i, e < 0 ? src.length : e);
      i = e < 0 ? src.length : e;
    } else if (c === "/" && d === "*") {
      const e = src.indexOf("*/", i + 2) + 2;
      blank(i, e);
      i = e;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
      prevSig = c;
    } else if (c === "/" && /[(,=:[!&|?{};\n]/.test(prevSig || "\n")) {
      let j = i + 1;
      let cls = false;
      while (j < src.length && (src[j] !== "/" || cls) && src[j] !== "\n") {
        if (src[j] === "[") cls = true;
        else if (src[j] === "]") cls = false;
        j += src[j] === "\\" ? 2 : 1;
      }
      blank(i, j + 1);
      i = j + 1;
      prevSig = "/";
    } else {
      if (!/\s/.test(c)) prevSig = c;
      i++;
    }
  }
  return out.join("");
}

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function candidates(file) {
  const src = readFileSync(join(KIE_TOOL, "src", "blender", file), "utf8");
  const masked = mask(src);
  const found = [];
  for (const [name, re, rep] of OPS) {
    for (const m of masked.matchAll(re)) {
      const line = src.slice(0, m.index).split("\n").length;
      const lineText = src.split("\n")[line - 1];
      if (/^\s*import /.test(lineText)) continue;
      const to = typeof rep === "function" ? rep(m[0]) : rep;
      found.push({ file, op: name, index: m.index, length: m[0].length, to, line, text: lineText.trim().slice(0, 140) });
    }
  }
  return found;
}

function runTests(cwd) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--test", "--test-timeout=600000", ...TESTS], { cwd, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env } });
    let out = "";
    child.stdout.on("data", (d) => (out = (out + d).slice(-20000)));
    const timer = setTimeout(() => child.kill("SIGKILL"), 900000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      done({ code, failed: [...out.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]) });
    });
  });
}

const rand = mulberry(Number(values.seed));
const all = values.files.split(",").flatMap(candidates);
const picked = [];
const pool = [...all];
while (picked.length < Math.min(Number(values.count), all.length)) picked.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);

const base = mkdtempSync(join(tmpdir(), "kie-mutation-"));
const results = [];
try {
  const jobs = Math.max(1, Number(values.jobs));
  const copies = [];
  for (let j = 0; j < jobs; j++) {
    const dir = join(base, `w${j}`, "tools", "kie");
    cpSync(KIE_TOOL, dir, { recursive: true, filter: (s) => !s.includes("node_modules") });
    copies.push(dir);
  }
  const clean = await runTests(copies[0]);
  if (clean.code !== 0) throw new Error(`the unmutated tests fail: ${clean.failed.join("; ")}`);
  let next = 0;
  await Promise.all(
    copies.map(async (dir) => {
      while (next < picked.length) {
        const m = picked[next++];
        const path = join(dir, "src", "blender", m.file);
        const original = readFileSync(join(KIE_TOOL, "src", "blender", m.file), "utf8");
        writeFileSync(path, original.slice(0, m.index) + m.to + original.slice(m.index + m.length));
        const r = await runTests(dir);
        writeFileSync(path, original);
        results.push({ ...m, killed: r.code !== 0, by: r.failed[0] ?? (r.code !== 0 ? "load error" : null) });
        if (!values.json) process.stderr.write(r.code !== 0 ? "." : "S");
      }
    }),
  );
} finally {
  rmSync(base, { recursive: true, force: true });
}
const survived = results.filter((r) => !r.killed).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
const summary = { seed: Number(values.seed), candidates: all.length, tested: results.length, killed: results.length - survived.length, survived: survived.length, score: +((results.length - survived.length) / results.length).toFixed(3), real_blender: Boolean(process.env.KIE_TEST_BLENDER), survivors: survived.map(({ file, line, op, text }) => ({ at: `${file}:${line}`, op, text })) };
if (values.json) console.log(JSON.stringify(summary, null, 2));
else {
  console.log(`\n${summary.tested} mutants of ${summary.candidates} candidates (seed ${summary.seed}): ${summary.killed} killed, ${summary.survived} survived, score ${summary.score}${summary.real_blender ? "" : " (unit tests only)"}`);
  for (const s of summary.survivors) console.log(`  ${s.at}  [${s.op}]  ${s.text}`);
}
