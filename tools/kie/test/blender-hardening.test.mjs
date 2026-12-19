// Texture baking, Blender pipeline hardening and the Blender parts of
// §15 and §17. Unit tests need nothing; "blender e2e" tests need a real Blender
// (KIE_TEST_BLENDER) and, for the import checks, Godot (KIE_TEST_GODOT or the KIE build).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as assets from "../src/blender/assets.mjs";
import * as blender from "../src/blender/blender.mjs";
import { validateGltf } from "../src/blender/gltf.mjs";
import { KIE_TOOL, godotBinary, tmp } from "./helpers/util.mjs";

const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

function project() {
  const dir = tmp("kie-hard-");
  writeFileSync(join(dir, "project.godot"), '[application]\nconfig/name="hardening-test"\n');
  mkdirSync(join(dir, ".git"));
  return dir;
}

function isolate() {
  process.env.KIE_HOME = tmp("kie-home-");
  delete process.env.KIE_BLENDER_SCRIPTS;
  delete process.env.KIE_TEST_MAC_APPS;
  delete process.env.KIE_TEST_HOST_ARCH;
}

function fakeBlender(mode = "ok") {
  const dir = tmp("kie-fake-blender-");
  const exe = join(dir, "blender");
  writeFileSync(exe, `#!/bin/sh\nFAKE_BLENDER_MODE=${mode} exec "${process.execPath}" "${join(KIE_TOOL, "test", "helpers", "fake-blender.mjs")}" "$@"\n`);
  chmodSync(exe, 0o755);
  process.env.KIE_BLENDER = exe;
  return exe;
}

function realBlender() {
  delete process.env.KIE_BLENDER;
  if (process.env.KIE_TEST_BLENDER) process.env.KIE_BLENDER = process.env.KIE_TEST_BLENDER;
  const b = blender.findBlender();
  return b && !/fake/.test(b.line) ? b : null;
}

async function makeBlend(ws, code, rel) {
  blender.allowScripts(ws, 5);
  try {
    await blender.runScript(ws, { code, script_args: { out: join(ws, rel) } });
  } finally {
    blender.allowScripts(ws, 0);
  }
  return join(ws, rel);
}

function glb(json) {
  let j = Buffer.from(JSON.stringify(json));
  if (j.length % 4) j = Buffer.concat([j, Buffer.alloc(4 - (j.length % 4), 0x20)]);
  const head = Buffer.alloc(20);
  head.write("glTF", 0, "latin1");
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(20 + j.length, 8);
  head.writeUInt32LE(j.length, 12);
  head.writeUInt32LE(0x4e4f534a, 16);
  return Buffer.concat([head, j]);
}

// ---------------------------------------------------------------------------------------------
// Unit: validation

test("hardening: asset settings outside safe ranges are rejected before Blender starts", () => {
  isolate();
  const ws = project();
  writeFileSync(join(ws, "a.blend"), "x");
  const base = { id: "a", source: "a.blend", target: "res://m/a.glb" };
  const bad = [
    [{ lods: { levels: [] } }, /1 to 6 levels/],
    [{ lods: { levels: Array(7).fill({ ratio: 0.5 }) } }, /1 to 6 levels/],
    [{ lods: { levels: [{ ratio: 0 }] } }, /above 0 and below 1/],
    [{ lods: { levels: [{ ratio: 1 }] } }, /above 0 and below 1/],
    [{ lods: { levels: [{ ratio: Number.NaN }] } }, /above 0 and below 1/],
    [{ lods: { levels: [{ ratio: 0.5, max_tris: 10 }] } }, /exactly one of/],
    [{ lods: { levels: [{}] } }, /exactly one of/],
    [{ lods: { levels: [{ max_tris: 2 }] } }, /at least 4/],
    [{ lods: { levels: [{ ratio: 0.5 }, { ratio: 0.2 }], distances: [10] } }, /one distance per level/],
    [{ lods: { levels: [{ ratio: 0.5 }, { ratio: 0.2 }], distances: [30, 10] } }, /increasing/],
    [{ collision: { mode: "sphere" } }, /box, convex or mesh/],
    [{ collision: { mode: "convex", max_hull_verts: 3 } }, /4 to 255/],
    [{ collision: { mode: "convex", max_hull_verts: 100000 } }, /4 to 255/],
    [{ objects: [] }, /1 to 500/],
    [{ objects: Array(501).fill("o") }, /1 to 500/],
    [{ objects: [7] }, /1 to 500/],
    [{ bake: { resolution: 1000 } }, /resolution must be one of/],
    [{ bake: { resolution: 8192 } }, /resolution must be one of/],
    [{ bake: { samples: 0 } }, /1 to 256/],
    [{ bake: { samples: 100000 } }, /1 to 256/],
    [{ bake: { channels: ["baseColor", "depth"] } }, /unknown bake channels: depth/],
    [{ bake: { uv: "lightmap" } }, /smart/],
    [{ bake: { script: "import os" } }, /unknown bake settings: script/],
    [{ bake: "yes" }, /true or an object/],
    [{ timeout_ms: 5 }, /timeout_ms/],
    [{ target: "res://m/a?.glb" }, /Windows does not allow/],
    [{ target: "res://m/con.glb" }, /reserved device name/],
    [{ target: "res://aux/a.glb" }, /reserved device name/],
  ];
  for (const [extra, re] of bad) {
    assert.throws(() => assets.addAsset(ws, { ...base, ...extra }), re, JSON.stringify(extra));
    assert.equal(existsSync(join(ws, ".kie", "assets.json")), false, `nothing written for ${JSON.stringify(extra)}`);
  }
  // The same settings at their limits are accepted.
  assets.addAsset(ws, { ...base, lods: { levels: [{ ratio: 0.5 }, { max_tris: 4 }], distances: [10, 30] }, collision: { mode: "convex", max_hull_verts: 255 }, bake: { resolution: 64, samples: 256, channels: ["baseColor", "occlusion"], uv: "existing" } });
  assets.addAsset(ws, { ...base, bake: true });
  assert.equal(assets.readManifest(ws).assets.length, 1);
});

test("hardening: two assets cannot write the same file, also when only letter case differs", () => {
  isolate();
  const ws = project();
  writeFileSync(join(ws, "a.blend"), "x");
  assets.addAsset(ws, { id: "one", source: "a.blend", target: "res://m/Crate.glb", lods: { levels: [{ ratio: 0.5 }] } });
  const before = readFileSync(join(ws, ".kie", "assets.json"), "utf8");
  assert.throws(() => assets.addAsset(ws, { id: "two", source: "a.blend", target: "res://m/crate.glb" }), /one and two would both write m\/crate\.glb/);
  assert.throws(() => assets.addAsset(ws, { id: "three", source: "a.blend", target: "res://m/crate_lod1.glb" }), /would both write m\/crate_lod1\.glb/);
  assets.addAsset(ws, { id: "four", source: "a.blend", target: "res://m/x.gltf" });
  assert.throws(() => assets.addAsset(ws, { id: "five", source: "a.blend", target: "res://m/X.GLTF", format: "GLTF_SEPARATE" }), /would both write m\/x\.gltf/);
  // Replacing an asset under its own id is not a collision with itself.
  assets.addAsset(ws, { id: "one", source: "a.blend", target: "res://m/Crate.glb" });
  assert.notEqual(readFileSync(join(ws, ".kie", "assets.json"), "utf8"), before);
  // A hand-edited manifest with a collision is refused when read.
  const m = JSON.parse(readFileSync(join(ws, ".kie", "assets.json"), "utf8"));
  m.assets.push({ id: "dup", source: "a.blend", target: "m/CRATE.glb" });
  writeFileSync(join(ws, ".kie", "assets.json"), JSON.stringify(m));
  assert.throws(() => assets.readManifest(ws), /would both write/);
  writeFileSync(join(ws, ".kie", "assets.json"), "[1,2]");
  assert.throws(() => assets.readManifest(ws), /must be an object/);
});

test("hardening: portable file names", () => {
  for (const ok of ["res://models/crate_01.glb", "art/My Crate.glb", "C:/proj/a.glb", "a/b.c/d.glb"]) assert.equal(assets.portableName(ok), null, ok);
  for (const bad of ["a/b|c.glb", "a/NUL.glb", "a/com1/x.glb", "a/trailing./x.glb", "a/space /x.glb", 'a/q"x.glb', "a/x\u0001.glb"]) assert.ok(assets.portableName(bad), bad);
});

// ---------------------------------------------------------------------------------------------
// Unit: macOS discovery and first-launch diagnostics (§17)

function macho(cpu) {
  const b = Buffer.alloc(64);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(cpu, 4);
  return b;
}

function fatMacho(cpus) {
  const b = Buffer.alloc(8 + cpus.length * 20 + 32);
  b.writeUInt32BE(0xcafebabe, 0);
  b.writeUInt32BE(cpus.length, 4);
  cpus.forEach((c, i) => b.writeUInt32BE(c, 8 + i * 20));
  return b;
}

test("hardening: Mach-O architecture is read from the header", () => {
  const dir = tmp("kie-macho-");
  const w = (name, buf) => (writeFileSync(join(dir, name), buf), join(dir, name));
  assert.deepEqual(blender.machoArchs(w("arm", macho(0x0100000c))), ["arm64"]);
  assert.deepEqual(blender.machoArchs(w("intel", macho(0x01000007))), ["x86_64"]);
  assert.deepEqual(blender.machoArchs(w("uni", fatMacho([0x01000007, 0x0100000c]))), ["x86_64", "arm64"]);
  assert.equal(blender.machoArchs(w("script", "#!/bin/sh\necho hi\n")), null);
  assert.equal(blender.machoArchs(w("tiny", "ab")), null);
  assert.equal(blender.machoArchs(join(dir, "missing")), null);
  // A corrupt universal header claiming a huge number of slices does not read out of bounds.
  const evil = fatMacho([0x01000007]);
  evil.writeUInt32BE(0xffffffff, 4);
  assert.ok(Array.isArray(blender.machoArchs(w("evil", evil))));
});

test("hardening: on an Intel Mac the Apple Silicon Blender is rejected with the reason, and the next candidate is used", async () => {
  isolate();
  const good = fakeBlender();
  delete process.env.KIE_BLENDER;
  const apps = tmp("kie-apps-");
  const mk = (app, content, mode = 0o755) => {
    const d = join(apps, app, "Contents", "MacOS");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "Blender"), content);
    chmodSync(join(d, "Blender"), mode);
    return join(d, "Blender");
  };
  const arm = mk("Blender 4.5.app", macho(0x0100000c));
  const noexec = mk("Blender.app", readFileSync(good), 0o644);
  const working = mk("Blender 4.2.app", readFileSync(good));
  mkdirSync(join(apps, "Blender Notes.app")); // a folder that only looks like Blender
  process.env.KIE_TEST_MAC_APPS = apps;
  process.env.KIE_TEST_HOST_ARCH = "x64";
  process.env.KIE_SECRET_FOR_TEST = "s3cr3t-value-must-not-leak";
  const savedPath = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const found = blender.findBlender();
    assert.equal(found.executable, working, "skips the arm64 build and the non-executable file");
    const d = blender.discoverBlender();
    const by = Object.fromEntries(d.candidates.map((c) => [c.path, c]));
    assert.equal(by[arm].usable, false);
    assert.match(by[arm].reason, /Apple Silicon download and cannot run on an Intel Mac/);
    assert.match(by[noexec].reason, /not executable/);
    assert.equal(by[working].used, true);
    assert.match(by[join(apps, "Blender Notes.app", "Contents", "MacOS", "Blender")].reason, /does not exist/);
    const s = await blender.status(project(), { selftest: true });
    assert.ok(s.discovery.candidates.length >= 4);
    const text = JSON.stringify([d, s]);
    assert.ok(!text.includes("s3cr3t-value-must-not-leak"), "diagnostics carry no environment values");
    assert.ok(!/"env"|PATH=/.test(text));
    // On Apple Silicon the same arm64 file is not rejected for its architecture.
    process.env.KIE_TEST_HOST_ARCH = "arm64";
    assert.doesNotMatch(blender.discoverBlender().candidates.find((c) => c.path === arm).reason, /Apple Silicon/);
  } finally {
    process.env.PATH = savedPath;
    delete process.env.KIE_SECRET_FOR_TEST;
    delete process.env.KIE_TEST_MAC_APPS;
    delete process.env.KIE_TEST_HOST_ARCH;
  }
});

test("hardening: with no Blender, status explains where it looked", async () => {
  isolate();
  delete process.env.KIE_BLENDER;
  const savedPath = process.env.PATH;
  process.env.PATH = "/nonexistent";
  process.env.KIE_BLENDER = "/nonexistent/blender";
  process.env.KIE_TEST_MAC_APPS = tmp("kie-no-apps-"); // an installed /Applications/Blender.app must not be found
  try {
    const s = await blender.status(project());
    assert.equal(s.found, false);
    assert.deepEqual(s.discovery.candidates, [{ path: "/nonexistent/blender", source: "KIE_BLENDER", usable: false, reason: "file does not exist" }]);
    assert.ok(s.discovery.searched.includes("PATH"));
  } finally {
    process.env.PATH = savedPath;
    delete process.env.KIE_BLENDER;
    delete process.env.KIE_TEST_MAC_APPS;
  }
});

// ---------------------------------------------------------------------------------------------
// Unit: process management, links, LOD paths, temp files, locks, stale outputs

test("hardening: every background request carries a deadline so an abandoned Blender ends itself", async () => {
  isolate();
  fakeBlender();
  const ws = project();
  writeFileSync(join(ws, "a.blend"), "x");
  const r = await blender.runOp("info", {}, { blend: join(ws, "a.blend"), timeoutMs: 20000 });
  assert.equal(r.request.deadline_s, 30);
  // The child environment carries no Python overrides that could load foreign code into Blender.
  assert.ok(!r.argv.includes("--enable-autoexec"));
});

test("hardening: opening a .blend for the person keeps embedded scripts off unless they ask", async () => {
  isolate();
  fakeBlender();
  const ws = project();
  writeFileSync(join(ws, "a.blend"), "x");
  const argvOf = async (o) => {
    const before = new Set(readdirSync(join(ws, ".kie", "blender")).filter((f) => f.endsWith(".out.json")));
    const r = blender.openInBlender(ws, "a.blend", o);
    for (let i = 0; i < 100; i++) {
      const f = readdirSync(join(ws, ".kie", "blender")).find((n) => n.endsWith(".out.json") && !before.has(n));
      if (f) {
        try {
          return { r, argv: JSON.parse(readFileSync(join(ws, ".kie", "blender", f), "utf8")).result.argv };
        } catch {
          /* still being written */
        }
      }
      await new Promise((d) => setTimeout(d, 50));
    }
    throw new Error("fake Blender did not answer");
  };
  mkdirSync(join(ws, ".kie", "blender"), { recursive: true });
  const a = await argvOf({ link_to: "res://m/a.glb" });
  assert.equal(a.argv[0], "--disable-autoexec");
  assert.match(a.r.embedded_scripts, /disabled/);
  const b = await argvOf({ trust_scripts: true });
  assert.equal(b.argv[0], "--enable-autoexec");
  // The MCP tool has no way to turn embedded scripts on: only the person's CLI flag does.
  const { blenderToolDefs } = await import("../src/blender/tools.mjs");
  const open = blenderToolDefs(() => ws).find((t) => t.name === "blender_open");
  assert.deepEqual(Object.keys(open.inputSchema.properties).sort(), ["blend", "format", "link_to"]);
  assert.equal(open.inputSchema.additionalProperties, false);
});

test("hardening: link ids do not depend on where the project is checked out", () => {
  isolate();
  const a = project();
  const b = project();
  for (const ws of [a, b]) writeFileSync(join(ws, "s.blend"), "x");
  const la = blender.addLink(a, "s.blend", "res://m/s.glb");
  const lb = blender.addLink(b, "s.blend", "res://m/s.glb");
  assert.equal(la.id, lb.id);
  assert.equal(la.source, "s.blend");
  const outside = join(tmp("kie-outside-"), "o.blend");
  writeFileSync(outside, "x");
  blender.addLink(a, outside, "res://m/o.glb");
  const links = blender.listLinks(a);
  assert.equal(links.find((l) => l.target === "m/s.glb").portable, undefined);
  const o = links.find((l) => l.target === "m/o.glb");
  assert.equal(o.portable, false);
  assert.match(o.note, /only works on this machine/);
});

test("hardening: LOD scene node paths follow the exported hierarchy and Godot's renaming", () => {
  const dir = tmp("kie-paths-");
  const f = join(dir, "x.glb");
  writeFileSync(
    f,
    glb({
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0, 3, 4, 5] }],
      nodes: [{ name: "Rig", children: [1] }, { name: "Body.001", mesh: 0, children: [2] }, { name: "Wheel:L", mesh: 0 }, { name: "Twin", mesh: 0 }, { name: "Twin", mesh: 0 }, { name: "Empty" }],
      meshes: [{ primitives: [{ attributes: {} }] }],
    }),
  );
  const { paths, ambiguous } = assets.godotNodePaths(f);
  assert.equal(paths.get("Body.001"), "Rig/Body_001");
  assert.equal(paths.get("Wheel:L"), "Rig/Body_001/Wheel_L");
  assert.equal(paths.has("Twin"), false, "duplicate sibling names get a number from Godot: not guessed");
  assert.deepEqual(ambiguous, ["Twin", "Twin"]);
  assert.equal(paths.has("Empty"), false, "only mesh nodes get visibility ranges");
  assert.equal(assets.godotNodeName('a.b:c@d/e"f%g'), "a_b_c_d_e_f_g");
});

test("hardening: temp folders of an interrupted export are swept, running ones are not", () => {
  isolate();
  const ws = project();
  const t = join(ws, ".kie", "blender", "tmp");
  for (const d of [".kie-export-old", ".kie-export-new", "someone-elses"]) {
    mkdirSync(join(t, d), { recursive: true });
    writeFileSync(join(t, d, "half.glb"), "partial");
  }
  const old = new Date(Date.now() - 2 * 3600000);
  utimesSync(join(t, ".kie-export-old"), old, old);
  utimesSync(join(t, "someone-elses"), old, old);
  assert.deepEqual(assets.sweepTemp(ws), [".kie-export-old"]);
  assert.deepEqual(readdirSync(t).sort(), [".kie-export-new", "someone-elses"]);
  assert.deepEqual(assets.sweepTemp(join(ws, "nowhere")), []);
});

test("hardening: one build at a time; a lock left by a dead process is taken over", async () => {
  isolate();
  fakeBlender();
  const ws = project();
  writeFileSync(join(ws, "a.blend"), "x");
  assets.addAsset(ws, { id: "a", source: "a.blend", target: "res://m/a.glb" });
  const lock = join(ws, ".kie", "blender", "build.lock");
  mkdirSync(join(ws, ".kie", "blender"), { recursive: true });
  // A live owner: this test process's parent (or init) certainly exists.
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, time: "t" }));
  const busy = await assets.buildAll(ws);
  assert.match(busy.results[0].error, /Another asset build is running/);
  assert.ok(existsSync(lock), "a live owner's lock is not removed");
  // A dead owner.
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(lock, JSON.stringify({ pid: dead, time: "t" }));
  const after = await assets.buildAll(ws);
  assert.doesNotMatch(after.results[0].error ?? "", /Another asset build/);
  assert.equal(existsSync(lock), false, "the lock is released even though the build failed");
  // Garbage in the lock file is treated as stale, not as a permanent block.
  writeFileSync(lock, "not json");
  assert.doesNotMatch((await assets.buildAll(ws)).results[0].error ?? "", /Another asset build/);
});

test("hardening: prune removes generated files of deleted assets but keeps edited ones", () => {
  isolate();
  const ws = project();
  writeFileSync(join(ws, "a.blend"), "x");
  assets.addAsset(ws, { id: "kept", source: "a.blend", target: "res://m/kept.glb" });
  mkdirSync(join(ws, "m"));
  mkdirSync(join(ws, ".kie", "blender", "reports"), { recursive: true });
  const put = (name, text) => (writeFileSync(join(ws, "m", name), text), { path: `m/${name}`, sha256: createHash("sha256").update(text).digest("hex"), bytes: text.length });
  const cache = { kept: { key: "k", outputs: [put("kept.glb", "K")] }, gone: { key: "g", outputs: [put("gone.glb", "G"), put("gone_lod1.glb", "L"), put("edited.glb", "E"), { ...put("kept.glb", "K") }, { path: "m/missing.glb", sha256: "0", bytes: 0 }] } };
  writeFileSync(join(ws, "m", "gone.glb.import"), "[remap]");
  writeFileSync(join(ws, "m", "edited.glb"), "someone changed this");
  writeFileSync(join(ws, ".kie", "blender", "asset-cache.json"), JSON.stringify(cache));
  writeFileSync(join(ws, ".kie", "blender", "reports", "gone.json"), "{}");
  const r = assets.pruneAssets(ws);
  assert.deepEqual(r.pruned, ["gone"]);
  assert.deepEqual(r.removed.sort(), ["m/gone.glb", "m/gone.glb.import", "m/gone_lod1.glb"]);
  assert.deepEqual(r.kept, [{ path: "m/edited.glb", reason: "changed since KIE wrote it" }]);
  assert.ok(existsSync(join(ws, "m", "kept.glb")), "a file a live asset still owns is never pruned");
  assert.ok(existsSync(join(ws, "m", "edited.glb")));
  assert.equal(existsSync(join(ws, ".kie", "blender", "reports", "gone.json")), false);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(ws, ".kie", "blender", "asset-cache.json"), "utf8"))), ["kept"]);
  assert.deepEqual(assets.pruneAssets(ws).pruned, [], "second run has nothing to do");
});

test("hardening: large files are hashed in pieces with the same result", () => {
  const f = join(tmp("kie-hash-"), "big.bin");
  const buf = Buffer.alloc(3 * (1 << 20) + 12345);
  for (let i = 0; i < buf.length; i += 4099) buf[i] = i % 251;
  writeFileSync(f, buf);
  assert.equal(assets.shaFile(f), createHash("sha256").update(buf).digest("hex"));
  writeFileSync(f, "");
  assert.equal(assets.shaFile(f), createHash("sha256").update("").digest("hex"));
});

test("hardening: the script gate cannot be opened from inside the project", async () => {
  isolate();
  fakeBlender();
  const ws = project();
  mkdirSync(join(ws, ".kie"), { recursive: true });
  // Things an agent could write: none of them is a grant.
  writeFileSync(join(ws, ".kie", "policy.json"), JSON.stringify({ tools: { blender_run_script: "allow" } }));
  writeFileSync(join(ws, ".kie", "blender.json"), JSON.stringify({ scripts: "allow", links: [] }));
  mkdirSync(join(ws, ".kie", "grants"), { recursive: true });
  writeFileSync(join(ws, ".kie", "grants", "blender-scripts.json"), JSON.stringify({ [ws]: { expires: "2999-01-01T00:00:00Z" } }));
  await assert.rejects(blender.runScript(ws, { code: "print(1)" }), /not allowed/);
  // Baking and builds accept no code: unknown keys are refused, so nothing reaches Blender's exec.
  writeFileSync(join(ws, "a.blend"), "x");
  await assert.rejects(blender.bake(ws, "a.blend", { code: "import os" }), /unknown bake settings: code/);
  await assert.rejects(blender.bake(ws, "a.blend", { objects: "Cube" }), /list of at most 500/);
  // A grant for another workspace does not apply here, and an expired grant is no grant.
  const other = project();
  blender.allowScripts(other, 5);
  assert.equal(blender.scriptsAllowed(ws).allowed, false);
  const g = join(process.env.KIE_HOME, "grants", "blender-scripts.json");
  writeFileSync(g, JSON.stringify({ [ws]: { expires: new Date(Date.now() - 1000).toISOString() } }));
  assert.equal(blender.scriptsAllowed(ws).allowed, false);
  writeFileSync(g, JSON.stringify({ [ws]: { expires: "not a date" } }));
  assert.equal(blender.scriptsAllowed(ws).allowed, false);
  // Denials are audited with the script's hash, not its text.
  const audit = readFileSync(join(ws, ".kie", "blender", "audit.jsonl"), "utf8");
  assert.match(audit, /"decision":"denied"/);
  assert.ok(!audit.includes("print(1)"));
});

// ---------------------------------------------------------------------------------------------
// E2E with a real Blender

const BAKE_SCENE = `
import bpy, bmesh
bpy.ops.wm.read_factory_settings(use_empty=True)
def mat(name, color, metallic, rough):
    m = bpy.data.materials.new(name); m.use_nodes = True
    p = m.node_tree.nodes["Principled BSDF"]
    p.inputs["Base Color"].default_value = (*color, 1); p.inputs["Metallic"].default_value = metallic; p.inputs["Roughness"].default_value = rough
    return m
red = mat("Red", (1, 0, 0), 1.0, 0.25)
blue = mat("Blue", (0, 0, 1), 0.0, 0.75)
# Blue gets a procedural bump: something glTF cannot carry without baking.
nt = blue.node_tree
noise = nt.nodes.new("ShaderNodeTexNoise"); bump = nt.nodes.new("ShaderNodeBump")
nt.links.new(noise.outputs[0], bump.inputs["Height"]); nt.links.new(bump.outputs["Normal"], nt.nodes["Principled BSDF"].inputs["Normal"])
me = bpy.data.meshes.new("Two"); bm = bmesh.new(); bmesh.ops.create_cube(bm, size=2.0); bm.to_mesh(me); bm.free()
me.materials.append(red); me.materials.append(blue)
for i, p in enumerate(me.polygons): p.material_index = i % 2
ob = bpy.data.objects.new("Two", me); bpy.context.scene.collection.objects.link(ob)
# A second object whose channels are all constant: nothing needs a texture.
grey = mat("Grey", (0.5, 0.5, 0.5), 0.0, 0.5)
me2 = bpy.data.meshes.new("Plain"); bm = bmesh.new(); bmesh.ops.create_cube(bm, size=1.0); bm.to_mesh(me2); bm.free()
me2.materials.append(grey)
ob2 = bpy.data.objects.new("Plain", me2); ob2.location = (4, 0, 0); bpy.context.scene.collection.objects.link(ob2)
# A third object whose own UV map runs far outside 0-1: baking onto it must be reported.
me3 = bpy.data.meshes.new("BadUV"); bm = bmesh.new(); bmesh.ops.create_cube(bm, size=1.0); bm.to_mesh(me3); bm.free()
uv = me3.uv_layers.new(name="UVMap")
for i, l in enumerate(uv.data): l.uv = (3.0 + (i % 4) * 0.01, 5.0 + (i // 4) * 0.01)
me3.materials.append(grey)
ob3 = bpy.data.objects.new("BadUV", me3); ob3.location = (8, 0, 0); bpy.context.scene.collection.objects.link(ob3)
bpy.ops.wm.save_as_mainfile(filepath=args["out"])
result = {"saved": args["out"]}
`;

test("blender e2e: baking produces correct textures, is incremental, protects the source and imports into Godot", { timeout: 1200000 }, async (t) => {
  isolate();
  if (!realBlender()) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  const ws = project();
  mkdirSync(join(ws, "art"));
  writeFileSync(join(ws, "art", ".gdignore"), "");
  const src = await makeBlend(ws, BAKE_SCENE, "art/two.blend");
  chmodSync(src, 0o444); // a read-only source must be enough: KIE never writes it
  const before = sha(src);
  const st = await blender.status(ws, { selftest: true });
  assert.equal(st.selftest.ok, true, JSON.stringify(st.selftest.problems));
  assert.equal(st.selftest.baking, true);

  const first = await blender.bake(ws, "art/two.blend", { resolution: 128 });
  assert.equal(first.ok, true, JSON.stringify(first.objects.map((o) => o.problems)));
  const two = first.objects.find((o) => o.object === "Two");
  const plain = first.objects.find((o) => o.object === "Plain");
  for (const ch of ["baseColor", "metallic", "roughness", "normal"]) assert.equal(two.channels[ch].baked, true, ch);
  assert.equal(two.channels.emissive.baked, false, "emission is the same constant on both slots: stays a value");
  // Independent of the bake's own statistics: metallic is 1 on red faces and 0 on blue ones, so
  // the texture must contain both extremes; roughness 0.25 and 0.75 likewise.
  assert.ok(two.channels.metallic.stats.max[0] > 0.95 && two.channels.metallic.stats.min[0] < 0.05, JSON.stringify(two.channels.metallic.stats));
  assert.ok(Math.abs(two.channels.roughness.stats.max[0] - 0.75) < 0.03, JSON.stringify(two.channels.roughness.stats));
  assert.ok(two.uv.coverage > 0.4 && two.uv.coverage <= 1);
  for (const ch of ["baseColor", "metallic", "roughness", "normal", "emissive", "alpha"]) assert.equal(plain.channels[ch].baked, false, `Plain.${ch} is constant`);
  assert.deepEqual(plain.channels.baseColor.value.slice(0, 3).map((v) => +v.toFixed(2)), [0.5, 0.5, 0.5]);
  assert.equal(plain.estimated_vram_bytes, 0);
  assert.ok(!two.folder.startsWith("/"), "folders are reported relative to the workspace");
  const png = readFileSync(join(ws, two.folder, two.channels.baseColor.file));
  assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
  assert.equal(png.readUInt32BE(16), 128);
  assert.equal(createHash("sha256").update(png).digest("hex"), two.channels.baseColor.sha256);

  // Incremental: same inputs reuse the cache; a setting change does not.
  const second = await blender.bake(ws, "art/two.blend", { resolution: 128 });
  assert.ok(second.objects.every((o) => o.cached), "second run is served from the cache");
  assert.equal(second.objects.find((o) => o.object === "Two").channels.baseColor.sha256, two.channels.baseColor.sha256);
  const other = await blender.bake(ws, "art/two.blend", { resolution: 64, objects: ["Two"] });
  assert.equal(other.objects.length, 1);
  assert.equal(other.objects[0].cached, false);
  // A damaged cache file is noticed (hash mismatch) and baked again, not shipped.
  writeFileSync(join(ws, two.folder, two.channels.metallic.file), "corrupt");
  const healed = await blender.bake(ws, "art/two.blend", { resolution: 128, objects: ["Two"] });
  assert.equal(healed.objects[0].cached, false);
  assert.equal(healed.objects[0].channels.metallic.sha256, two.channels.metallic.sha256, "re-bake is bit-identical");

  // A planted bad bake: the object's own UVs lie outside 0-1 and cover almost nothing.
  const badUv = await blender.bake(ws, "art/two.blend", { resolution: 64, objects: ["BadUV"], uv: "existing" });
  assert.equal(badUv.ok, false);
  assert.match(badUv.objects[0].problems.join("\n"), /faces have UVs outside 0-1/);
  assert.match(badUv.objects[0].problems.join("\n"), /cover only \d+% of the texture/);
  assets.addAsset(ws, { id: "baduv", source: "art/two.blend", target: "res://assets/baduv.glb", objects: ["BadUV"], bake: { resolution: 64, uv: "existing" } });
  const badBuild = (await assets.buildAll(ws, { id: "baduv" })).results[0];
  assert.equal(badBuild.ok, false, "a bake with problems fails the build");
  assert.equal(badBuild.gltf_valid, true);
  assert.match(badBuild.bake.objects[0].problems.join("\n"), /UVs outside 0-1/);
  await assert.rejects(blender.bake(ws, "art/two.blend", { objects: ["NoSuchObject"] }), /NoSuchObject|not found|no mesh/i);

  // Through the asset compiler: the export carries the baked material.
  assets.addAsset(ws, { id: "two", source: "art/two.blend", target: "res://assets/two.glb", objects: ["Two"], bake: { resolution: 128 }, collision: { mode: "box" } });
  const built = (await assets.buildAll(ws, { id: "two" })).results[0];
  assert.equal(built.ok, true, JSON.stringify(built));
  assert.deepEqual(built.bake.objects[0].textures.sort(), ["baseColor", "metallic", "normal", "roughness"]);
  assert.equal(built.bake.objects[0].cached, true, "the build reuses the textures blender_bake made");
  const v = validateGltf(join(ws, "assets", "two.glb"));
  assert.equal(v.valid, true, JSON.stringify(v.errors));
  assert.equal(v.stats.render_primitives, 1, "two material slots became one draw call");
  const report = JSON.parse(readFileSync(join(ws, ".kie", "blender", "reports", "two.json"), "utf8"));
  assert.ok(report.budget.rows.some((r) => r.metric === "texture_max_size" && r.value === 128 && r.note === "baked textures"));
  assert.equal((await assets.buildAll(ws)).skipped, 2);

  // Source protection: byte-identical, still read-only, no backup or temp files beside it.
  assert.equal(sha(src), before, "the source .blend is byte-identical after bake and build");
  assert.deepEqual(readdirSync(join(ws, "art")).sort(), [".gdignore", "two.blend"]);

  const godot = process.env.KIE_TEST_GODOT ?? godotBinary();
  if (!godot) return t.diagnostic("no Godot binary: import checks skipped");
  execFileSync(godot, ["--headless", "--path", ws, "--import"], { stdio: "ignore", timeout: 300000 });
  writeFileSync(join(ws, "check.gd"), `extends SceneTree
func _init():
	var c = load("res://assets/two.glb").instantiate()
	var mi = c.find_children("*", "MeshInstance3D", true, false)[0]
	var m = mi.mesh.surface_get_material(0)
	print("KIE_SURFACES ", mi.mesh.get_surface_count())
	print("KIE_TEX ", m.albedo_texture != null, " ", m.metallic_texture != null, " ", m.roughness_texture != null, " ", m.normal_enabled and m.normal_texture != null)
	var img = m.albedo_texture.get_image()
	img.decompress()
	var red = 0
	var blue = 0
	var other = 0
	for y in img.get_height():
		for x in img.get_width():
			var p = img.get_pixel(x, y)
			if p.r > 0.8 and p.g < 0.2 and p.b < 0.2: red += 1
			elif p.b > 0.8 and p.r < 0.2 and p.g < 0.2: blue += 1
			elif p.r + p.g + p.b > 0.3: other += 1
	var total = float(img.get_width() * img.get_height())
	print("KIE_PIX ", img.get_width(), " ", red / total, " ", blue / total, " ", other / total)
	print("KIE_BODY ", c.find_children("*", "StaticBody3D", true, false).size())
	c.free()
	quit(0)
`);
  const outText = execFileSync(godot, ["--headless", "--path", ws, "-s", "check.gd"], { encoding: "utf8", timeout: 120000 });
  assert.match(outText, /KIE_SURFACES 1\n/);
  assert.match(outText, /KIE_TEX true true true true/);
  const pix = outText.match(/KIE_PIX (\d+) ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)/);
  assert.ok(pix, outText);
  assert.equal(+pix[1], 128);
  assert.ok(+pix[2] > 0.15, `red texels ${pix[2]}`);
  assert.ok(+pix[3] > 0.15, `blue texels ${pix[3]}`);
  assert.ok(+pix[4] < 0.05, `texels that are neither red nor blue: ${pix[4]}`);
  assert.match(outText, /KIE_BODY 1\n/);
  assert.equal(assets.importStatus(ws, "res://assets/two.glb").state, "imported");
});

const HARD_SCENE = `
import bpy, bmesh, math
bpy.ops.wm.read_factory_settings(use_empty=True)
def cube(name, size=1.0, loc=(0, 0, 0), parent=None):
    me = bpy.data.meshes.new(name); bm = bmesh.new(); bmesh.ops.create_cube(bm, size=size)
    bmesh.ops.subdivide_edges(bm, edges=bm.edges[:], cuts=4, use_grid_fill=True); bm.to_mesh(me); bm.free()
    me.uv_layers.new(name="UVMap")
    ob = bpy.data.objects.new(name, me); ob.location = loc; bpy.context.scene.collection.objects.link(ob)
    if parent: ob.parent = parent
    return ob
rig = bpy.data.objects.new("Rig", None); bpy.context.scene.collection.objects.link(rig)
body = cube("Body.001", 2.0, (0, 0, 1), rig)
if args.get("defects"):
    stretch = bpy.data.objects.new("Stretch", None); stretch.scale = (1, 3, 1); bpy.context.scene.collection.objects.link(stretch)
    sheared = cube("Sheared", 1.0, (5, 0, 0), stretch); sheared.rotation_euler = (0, 0, math.radians(30))
    flat = cube("Flat", 1.0, (8, 0, 0)); flat.scale = (1, 1, 0)
    far = cube("Far", 1.0, (50000, 0, 0))
    m = bpy.data.materials.new("Glass"); m.use_nodes = True
    p = m.node_tree.nodes["Principled BSDF"]
    (p.inputs.get("Transmission Weight") or p.inputs.get("Transmission")).default_value = 1.0
    for name, path, sock in (("abs", "/somewhere/else/Wood.png", "Base Color"), ("win", "C:\\\\Users\\\\artist\\\\tex\\\\Metal.png", "Roughness"), ("up", "//../shared/Rock.png", "Metallic")):
        img = bpy.data.images.new(name, 4, 4); img.source = "FILE"; img.filepath = path
        t = m.node_tree.nodes.new("ShaderNodeTexImage"); t.image = img
        m.node_tree.links.new(t.outputs[0], p.inputs[sock])
    flat.data.materials.append(m)
bpy.ops.wm.save_as_mainfile(filepath=args["out"], relative_remap=False)
result = {"saved": args["out"]}
`;

test("blender e2e: invalid transforms, non-portable texture paths and non-glTF material features are reported", { timeout: 600000 }, async (t) => {
  isolate();
  if (!realBlender()) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  const ws = project();
  blender.allowScripts(ws, 5);
  await blender.runScript(ws, { code: HARD_SCENE, script_args: { out: join(ws, "h.blend"), defects: true } });
  blender.allowScripts(ws, 0);
  const g = await blender.runOp("analyze", {}, { blend: join(ws, "h.blend") });
  const has = (code, object) => g.issues.some((i) => i.code === code && i.object === object);
  assert.ok(has("sheared_transform", "Sheared"), JSON.stringify(g.issues.map((i) => [i.code, i.object])));
  assert.ok(has("zero_scale", "Flat"));
  assert.ok(has("far_from_origin", "Far"));
  assert.ok(!has("sheared_transform", "Body.001") && !has("zero_scale", "Body.001") && !has("far_from_origin", "Body.001"), "a clean parented object raises none of them");
  assert.equal(g.ok, false);
  const m = await blender.runOp("materials", {}, { blend: join(ws, "h.blend") });
  const glass = m.materials.find((x) => x.name === "Glass");
  assert.deepEqual(glass.extended_features, ["transmission (glass)"]);
  const text = glass.problems.join("\n");
  assert.match(text, /outside core glTF PBR/);
  const all = JSON.stringify(m);
  assert.match(all, /absolute path: breaks on any other machine/);
  // Blender on macOS/Linux stores a Windows path with forward slashes; the drive letter gives it away.
  assert.match(glass.images.find((i) => i.name === "win").path_problems.join(), /absolute path/);
  assert.match(all, /leaves the \.blend's folder/);
  // The token-efficient summary is much smaller than the full listing and keeps the totals.
  const full = await blender.info(ws, "h.blend");
  const brief = await blender.info(ws, "h.blend", { summary: true });
  assert.deepEqual(brief.totals, full.totals);
  assert.equal(brief.heaviest_meshes.length, 4);
  assert.ok(JSON.stringify(brief).length < JSON.stringify(full).length / 2);
});

test("blender e2e: LOD scene works for parented and renamed objects; stale outputs go; builds are reproducible", { timeout: 900000 }, async (t) => {
  isolate();
  if (!realBlender()) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  const ws = project();
  mkdirSync(join(ws, "art"));
  writeFileSync(join(ws, "art", ".gdignore"), "");
  const src = await makeBlend(ws, HARD_SCENE, "art/h.blend");
  const before = sha(src);
  const asset = { id: "h", source: "art/h.blend", target: "res://assets/h.glb", lods: { levels: [{ ratio: 0.5 }, { ratio: 0.2 }], distances: [12, 30] } };
  assets.addAsset(ws, asset);
  const first = (await assets.buildAll(ws)).results[0];
  assert.equal(first.gltf_valid, true);
  assert.equal(first.warnings, undefined, JSON.stringify(first.warnings));
  const tscn = readFileSync(join(ws, "assets", "h_lods.tscn"), "utf8");
  assert.match(tscn, /\[node name="Body_001" parent="LOD0\/Rig"\]/);
  assert.match(tscn, /\[node name="Body_001_LOD1" parent="LOD1"\]/);
  // Both directions of the LOD error are measured.
  const rep = JSON.parse(readFileSync(join(ws, ".kie", "blender", "reports", "h.json"), "utf8"));
  const lvl = rep.lods[0].levels[1].surface_error;
  assert.ok(lvl.source_to_lod_max >= 0 && lvl.lod_to_source_max >= 0 && lvl.max >= Math.max(lvl.source_to_lod_max, lvl.lod_to_source_max) - 1e-9);

  // Reproducible: a forced rebuild of the same source writes nothing new.
  const again = (await assets.buildAll(ws, { force: true })).results[0];
  assert.equal(again.changed, false, "identical bytes: no file replaced, Godot has nothing to reimport");
  const hist = assets.assetHistory(ws, "h");
  assert.deepEqual(hist[0].outputs, hist[1].outputs);

  const godot = process.env.KIE_TEST_GODOT ?? godotBinary();
  if (godot) {
    execFileSync(godot, ["--headless", "--path", ws, "--import"], { stdio: "ignore", timeout: 300000 });
    writeFileSync(join(ws, "check.gd"), `extends SceneTree
func _init():
	var l = load("res://assets/h_lods.tscn").instantiate()
	for p in ["LOD0/Rig/Body_001", "LOD1/Body_001_LOD1", "LOD2/Body_001_LOD2"]:
		var m = l.get_node_or_null(p)
		print("KIE_LOD ", p, " ", m.get_class() if m else "missing", " ", m.visibility_range_begin if m else -1, " ", m.visibility_range_end if m else -1)
	print("KIE_COUNT ", l.find_children("*", "MeshInstance3D", true, false).size())
	l.free()
	quit(0)
`);
    const outText = execFileSync(godot, ["--headless", "--path", ws, "-s", "check.gd"], { encoding: "utf8", timeout: 120000 });
    assert.match(outText, /KIE_LOD LOD0\/Rig\/Body_001 MeshInstance3D 0(\.0)? 12(\.0)?\n/);
    assert.match(outText, /KIE_LOD LOD1\/Body_001_LOD1 MeshInstance3D 12(\.0)? 30(\.0)?\n/);
    assert.match(outText, /KIE_LOD LOD2\/Body_001_LOD2 MeshInstance3D 30(\.0)? 0(\.0)?\n/);
    assert.match(outText, /KIE_COUNT 3\n/, "no extra nodes were created by a wrong override path");
  } else t.diagnostic("no Godot binary: LOD scene load check skipped");

  // Config change: one LOD level less. The file of the dropped level goes, with its .import;
  // a file the person edited is kept and named.
  writeFileSync(join(ws, "assets", "h_lod2.glb.import"), "[remap]\n");
  assets.addAsset(ws, { ...asset, lods: { levels: [{ ratio: 0.5 }], distances: [12] } });
  const third = (await assets.buildAll(ws)).results[0];
  assert.deepEqual(third.removed_stale.sort(), ["assets/h_lod2.glb", "assets/h_lod2.glb.import"]);
  assert.equal(existsSync(join(ws, "assets", "h_lod2.glb")), false);
  writeFileSync(join(ws, "assets", "h_lod1.glb"), "edited by hand");
  assets.addAsset(ws, { id: "h", source: "art/h.blend", target: "res://assets/h.glb" });
  const fourth = (await assets.buildAll(ws)).results[0];
  assert.match(fourth.warnings.join("\n"), /assets\/h_lod1\.glb is no longer produced by this asset but was kept/);
  assert.ok(existsSync(join(ws, "assets", "h_lod1.glb")));
  assert.equal(existsSync(join(ws, "assets", "h_lods.tscn")), false, "the LOD scene of an asset without LODs is removed");
  assert.equal(sha(src), before, "source untouched through four builds");
  assert.deepEqual(readdirSync(join(ws, "art")).sort(), [".gdignore", "h.blend"]);
  assert.deepEqual(readdirSync(join(ws, ".kie", "blender", "tmp")), [".gdignore"], "no temp folders left behind");
  assert.equal(existsSync(join(ws, ".kie", "blender", "build.lock")), false);
});

test("blender e2e: read-only operations never change the source file", { timeout: 900000 }, async (t) => {
  isolate();
  if (!realBlender()) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  const ws = project();
  mkdirSync(join(ws, "art"));
  const src = await makeBlend(ws, HARD_SCENE, "art/h.blend");
  chmodSync(src, 0o444);
  const before = sha(src);
  const mtime = readFileSync(src).length;
  await blender.info(ws, "art/h.blend");
  await blender.lint(ws, "art/h.blend");
  await blender.runOp("analyze", { intersections: true }, { blend: src });
  await blender.runOp("materials", {}, { blend: src });
  await blender.runOp("lod", { levels: [{ ratio: 0.3 }] }, { blend: src });
  for (const mode of ["box", "convex", "mesh"]) await blender.runOp("collision", { mode }, { blend: src });
  await blender.exportGltf(ws, "art/h.blend", "res://m/h.gltf");
  await blender.exportGltf(ws, "art/h.blend", "res://m/h.glb");
  assert.equal(sha(src), before);
  assert.equal(readFileSync(src).length, mtime);
  assert.deepEqual(readdirSync(join(ws, "art")), ["h.blend"], "no .blend1 backup, no temp file");
  // .gltf + .bin: both valid together, and the temp folder is empty afterwards.
  assert.equal(validateGltf(join(ws, "m", "h.gltf")).valid, true);
  assert.deepEqual(readdirSync(join(ws, ".kie", "blender", "tmp")).filter((f) => f !== ".gdignore"), []);
});

test("blender e2e: a Blender that KIE stopped waiting for ends itself at the deadline", { timeout: 120000 }, async (t) => {
  isolate();
  const b = realBlender();
  if (!b) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  if (process.platform === "win32") return t.skip("SIGALRM is POSIX only");
  const dir = tmp("kie-deadline-");
  writeFileSync(join(dir, "req.json"), JSON.stringify({ op: "run_script", args: { code: "import time\ntime.sleep(60)" }, deadline_s: 2 }));
  const started = Date.now();
  const child = spawn(b.executable, ["--background", "--factory-startup", "--python", blender.BRIDGE_SCRIPT, "--", join(dir, "req.json"), join(dir, "res.json")], { stdio: "ignore" });
  const { code, signal } = await new Promise((done) => child.on("exit", (c, s) => done({ code: c, signal: s })));
  const took = Date.now() - started;
  assert.ok(took < 30000, `ended after ${took} ms`);
  assert.ok(signal === "SIGALRM" || code !== 0, `ended by ${signal ?? code}`);
  assert.equal(existsSync(join(dir, "res.json")), false, "no success was reported");
});

test("blender e2e: an export interrupted by a kill leaves the old file intact", { timeout: 300000 }, async (t) => {
  isolate();
  const b = realBlender();
  if (!b) return t.skip("no Blender found (set KIE_TEST_BLENDER)");
  const ws = project();
  await blender.procgen(ws, { generator: "industrial_facility", seed: 5, save_blend: "big.blend", target: "res://m/big.glb" });
  const good = sha(join(ws, "m", "big.glb"));
  // Change the source so a new export would differ, then kill Blender at random moments.
  await blender.procgen(ws, { generator: "industrial_facility", seed: 6, save_blend: "big.blend", overwrite: true });
  let kills = 0;
  for (let ms = 60; ms <= 6000; ms += 60) {
    let finished = false;
    try {
      await blender.runOp("export_gltf", { path: join(ws, "m", "big.glb"), format: "GLB", tmp_root: join(ws, ".kie", "blender", "tmp") }, { blend: join(ws, "big.blend"), timeoutMs: ms });
      finished = true;
    } catch (e) {
      assert.match(e.message, /timed out/);
      kills++;
    }
    // Whenever the kill lands, the target is a complete file: the old one, or the new one if the
    // rename had already happened. Never a partial file.
    assert.equal(validateGltf(join(ws, "m", "big.glb")).valid, true, `valid after kill at ${ms} ms`);
    if (finished || sha(join(ws, "m", "big.glb")) !== good) break;
  }
  assert.ok(kills >= 2, `Blender was killed mid-run ${kills} times`);
  assert.notEqual(sha(join(ws, "m", "big.glb")), good, "the uninterrupted run replaced the file");
  // Killed runs leave temp folders in KIE's own tmp (ignored by Godot); the next build sweeps old ones.
  assert.ok(readdirSync(join(ws, ".kie", "blender", "tmp")).every((f) => f.startsWith(".kie-export-") || f === ".gdignore"));
  assert.deepEqual(readdirSync(join(ws, "m")).filter((f) => f.includes("tmp") || f.startsWith(".")), [], "no partial files beside the target");
});
