// KIE Zero-Copy Runtime Lab runner: builds engine/lab/zerocopy/zerocopy_bench.cpp with the
// system C++ compiler (cached by source hash under build/lab/) and runs it. The benchmark is
// standalone C++ (no Godot headers); it measures layout, buffer sync and a triple-buffer
// hand-off between threads, and checks each result (matching outputs, zero torn frames).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const kieRoot = () => fileURLToPath(new URL("../../../..", import.meta.url));

export function findCompiler() {
  for (const c of [process.env.CXX, "c++", "clang++", "g++"].filter(Boolean)) {
    if (spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0) return c;
  }
  return null;
}

export function buildBench({ sanitize = false } = {}) {
  const src = join(kieRoot(), "engine", "lab", "zerocopy", "zerocopy_bench.cpp");
  const cxx = findCompiler();
  if (!cxx) throw new Error("No C++ compiler found (install Xcode command line tools or g++)");
  const hash = createHash("sha256").update(readFileSync(src)).update(sanitize ? "tsan" : "O2").digest("hex").slice(0, 12);
  const dir = join(kieRoot(), "build", "lab");
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, `zerocopy_bench-${hash}`);
  if (!existsSync(bin)) {
    const flags = sanitize ? ["-O1", "-g", "-fsanitize=thread"] : ["-O2"];
    execFileSync(cxx, [...flags, "-std=c++17", "-pthread", src, "-o", bin], { stdio: "pipe" });
  }
  return { bin, cxx };
}

/** Build (if needed) and run. entities: 1,000..20,000,000. */
export function runZeroCopy({ entities = 1_000_000, sanitize = false } = {}) {
  if (!(Number.isInteger(entities) && entities >= 1000 && entities <= 20_000_000)) throw new Error("entities: integer 1,000..20,000,000");
  const { bin, cxx } = buildBench({ sanitize });
  const r = spawnSync(bin, [String(entities)], { encoding: "utf8", timeout: 300000, env: { ...process.env, TSAN_OPTIONS: "halt_on_error=1" } });
  if (r.status !== 0) throw new Error(`zerocopy bench failed (${r.status}): ${(r.stderr || "").slice(0, 2000)}`);
  const out = JSON.parse(r.stdout);
  out.compiler = cxx;
  out.sanitizer = sanitize ? "thread" : null;
  out.sanitizer_warnings = /WARNING: ThreadSanitizer/.test(r.stderr ?? "");
  out.ok = out.layout.results_match && out.sync.results_match && out.handoff.torn_or_backwards === 0 && !out.sanitizer_warnings;
  out.machine_note = "measured on the machine that ran it; Linux cloud numbers say nothing about the Mac";
  return out;
}
