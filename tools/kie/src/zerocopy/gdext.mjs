// KIE GDExtension sync lab runner: builds engine/lab/gdext_sync (a dependency-free GDExtension
// written against gdextension_interface.h) with build.sh, then runs its Godot project headless.
// The extension steps a C++-owned SoA simulation each frame and hands instance transforms to a
// RenderingServer MultiMesh through three paths (per-instance calls, new bulk array, persistent
// bulk array with dirty rewrite), reads the buffers back from Godot and prints one JSON line.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findCompiler, kieRoot } from "./zerocopy.mjs";
import { resolveGodot } from "../sim/sim.mjs";

export const labDir = () => join(kieRoot(), "engine", "lab", "gdext_sync");

const SOURCES = ["gdext_sync.cpp", "gdext_sync_sim.h", "include/gdextension_interface.h", "build.sh"];

/** Build the extension if sources, compiler or mode changed. Returns { lib, cxx, rebuilt }. */
export function buildGdext({ sanitize = false } = {}) {
  const dir = labDir();
  const cxx = findCompiler();
  if (!cxx) throw new Error("No C++ compiler found (install Xcode command line tools or g++)");
  const lib = join(dir, "project", "bin", process.platform === "darwin" ? "libkie_gdext_sync.dylib" : "libkie_gdext_sync.so");
  const h = createHash("sha256");
  for (const f of SOURCES) h.update(readFileSync(join(dir, f)));
  const stampValue = `${h.update(cxx).update(sanitize ? "asan" : "O2").digest("hex")}\n`;
  const stamp = join(dir, "project", "bin", ".build-stamp");
  if (existsSync(lib) && existsSync(stamp) && readFileSync(stamp, "utf8") === stampValue) return { lib, cxx, rebuilt: false };
  const r = spawnSync("sh", [join(dir, "build.sh")], { encoding: "utf8", env: { ...process.env, CXX: cxx, SANITIZE: sanitize ? "1" : "0" } });
  if (r.status !== 0) throw new Error(`gdext build failed: ${(r.stderr || r.stdout || "").slice(0, 2000)}`);
  writeFileSync(stamp, stampValue);
  return { lib, cxx, rebuilt: true };
}

// A project that was never opened in the editor has no extension list, and Godot only loads
// extensions listed there. Writing it directly avoids an import pass.
function ensureExtensionList(projectDir) {
  const d = join(projectDir, ".godot");
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "extension_list.cfg"), "res://kie_gdext_sync.gdextension\n");
}

// Linux only: Godot opens extensions with RTLD_DEEPBIND, which ASan refuses, so a small shim
// (asan_dlopen_shim.c) drops that flag. Returns the env to add, or throws why it cannot be done.
function sanitizerEnv(cxx) {
  if (process.platform !== "linux") throw new Error("--sanitize is only wired for Linux");
  const asan = spawnSync(cxx, ["-print-file-name=libasan.so"], { encoding: "utf8" }).stdout.trim();
  if (!asan.startsWith("/") || !existsSync(asan)) throw new Error(`libasan.so not found via ${cxx}`);
  const shim = join(labDir(), "project", "bin", "asan_dlopen_shim.so");
  const r = spawnSync("cc", ["-O1", "-shared", "-fPIC", join(labDir(), "asan_dlopen_shim.c"), "-o", shim, "-ldl"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`shim build failed: ${r.stderr}`);
  return {
    LD_PRELOAD: `${shim}:${asan}`,
    ASAN_OPTIONS: "verify_asan_link_order=0:detect_leaks=0:halt_on_error=1",
    UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
  };
}

/** Build if needed and run the lab headless. entities: list of 1..2,000,000; frames: 1..10,000. */
export function runGdextSync({ entities = [1000, 10000, 100000], frames = 60, seed = 1, awakePct = 10, sanitize = false, godot = null, timeoutMs = 600000 } = {}) {
  if (!Array.isArray(entities) || !entities.length || !entities.every((n) => Number.isInteger(n) && n >= 1 && n <= 2_000_000)) throw new Error("entities: integers 1..2,000,000");
  if (!(Number.isInteger(frames) && frames >= 1 && frames <= 10_000)) throw new Error("frames: integer 1..10,000");
  if (!(Number.isInteger(awakePct) && awakePct >= 0 && awakePct <= 100)) throw new Error("awake percent: integer 0..100");
  const build = buildGdext({ sanitize });
  const exe = godot ?? resolveGodot(kieRoot());
  const projectDir = join(labDir(), "project");
  ensureExtensionList(projectDir);
  const env = {
    ...process.env,
    KIE_GDEXT_ENTITIES: entities.join(","),
    KIE_GDEXT_FRAMES: String(frames),
    KIE_GDEXT_SEED: String(seed),
    KIE_GDEXT_AWAKE_PCT: String(awakePct),
    ...(sanitize ? sanitizerEnv(build.cxx) : {}),
  };
  const t0 = Date.now();
  const r = spawnSync(exe, ["--headless", "--path", projectDir], { encoding: "utf8", env, timeout: timeoutMs, maxBuffer: 64 << 20 });
  const all = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("KIE_GDEXT_SYNC "));
  if (!line) throw new Error(`gdext lab produced no result (exit ${r.status}${r.error ? `, ${r.error.message}` : ""}): ${all.slice(-2000)}`);
  const out = JSON.parse(line.slice("KIE_GDEXT_SYNC ".length));
  const sanitizerReports = (all.match(/ERROR: AddressSanitizer|runtime error:/g) ?? []).length;
  out.godot = exe;
  out.godot_exit = r.status;
  out.wall_ms = Date.now() - t0;
  out.compiler = build.cxx;
  out.rebuilt = build.rebuilt;
  out.sanitizer = sanitize ? "address,undefined" : null;
  out.sanitizer_reports = sanitizerReports;
  out.ok = out.ok === true && r.status === 0 && sanitizerReports === 0;
  out.verified =
    "bulk_new_array and bulk_persistent_dirty: buffer read back from Godot every frame and compared bit-exactly with the C++ state. " +
    "per_instance: the dummy renderer drops per-instance transforms, so only the arguments it passes are checked against the bulk layout on the C++ side.";
  out.machine_note = "measured on the machine that ran it; Linux cloud numbers say nothing about the Mac (macOS build untested)";
  return out;
}
