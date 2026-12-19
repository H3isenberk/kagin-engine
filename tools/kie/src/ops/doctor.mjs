// kie doctor: checks the environment KIE needs and says how to fix what is missing.
import { execFileSync } from "node:child_process";
import { freemem, totalmem, cpus, arch, platform } from "node:os";
import { statfsSync } from "node:fs";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readDiscovery } from "../bridge-client.mjs";
import { findProject } from "../project.mjs";
import { resolveGodot } from "../sim/sim.mjs";
import { discoverSkills, kieHome } from "../skills/skills.mjs";
import { discoverBlender, findBlender, RECOMMENDED } from "../blender/blender.mjs";

const run = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 }).trim();
  } catch {
    return null;
  }
};

export function doctor(workspace) {
  const kieRoot = process.env.KIE_ROOT ?? resolve(new URL("../../../../", import.meta.url).pathname);
  const checks = [];
  const add = (name, ok, detail, fix) => checks.push({ name, ok, detail, ...(ok ? {} : { fix }) });
  const [maj, min] = process.versions.node.split(".").map(Number);
  add("Node.js >= 22.13", maj > 22 || (maj === 22 && min >= 13), process.versions.node, "Install Node.js 22.13 or newer (LTS installer from nodejs.org, or brew install node)");
  add("git", Boolean(run("git", ["--version"])), run("git", ["--version"]) ?? "not found", "Install git (Xcode command line tools on macOS)");
  buildChecks(add, kieRoot);
  const godot = resolveGodot(workspace);
  const gv = run(godot, ["--version"]);
  add("KIE editor build", Boolean(gv), gv ? `${godot} (${gv})` : `${godot} not runnable`, "tools/build-editor.sh");
  const t3 = [process.env.KIE_T3_COMMAND, join(kieRoot, "build/out/t3/node_modules/.bin/t3")].find((p) => p && existsSync(p)) ?? "t3";
  const tv = run(t3, ["--version"]);
  add("T3 Code CLI (Agent Studio)", Boolean(tv), tv ? `${t3} ${tv}` : "not found", "tools/build-t3.sh");
  const pin = readFileSync(join(kieRoot, "upstream/PINS"), "utf8").match(/^t3code\s+(\S+)/m)?.[1];
  if (tv && pin) add("T3 Code matches pin", tv.includes(pin), `${tv} vs pin ${pin}`, "tools/build-t3.sh reinstalls the pinned version");
  const settings = join(kieHome(), "t3", "userdata", "settings.json");
  let mcp = false;
  try {
    mcp = Boolean(JSON.parse(readFileSync(settings, "utf8")).mcpServers?.kie);
  } catch {
    /* not yet started */
  }
  add("KIE MCP server registered for agents", mcp, mcp ? settings : "not yet (registered the first time the editor starts Agent Studio)", "Open the project in the KIE editor once");
  add("Skills installed", discoverSkills(workspace).size > 0, `${discoverSkills(workspace).size} visible`, "tools/install-skills.sh");
  // Optional: Blender (separate app) for the blender_* and asset_* tools. Never fails the doctor.
  const blender = findBlender();
  // First-launch help: a Blender that is present but unusable (wrong CPU build, not executable) is named.
  const rejected = blender ? null : discoverBlender().candidates.find((c) => !c.usable && c.reason !== "file does not exist");
  checks.push({ name: "Blender (optional)", ok: true, optional: true, detail: blender ? `${blender.executable} (${blender.line})${blender.recommended ? "" : `; KIE is tested with ${RECOMMENDED} LTS`}` : `not found: install Blender ${RECOMMENDED} LTS for blender_* tools, then kie blender status${rejected ? `. Rejected: ${rejected.path} (${rejected.reason})` : ""}` });
  const project = findProject(workspace);
  if (project) {
    const d = readDiscovery(project);
    let alive = false;
    try {
      alive = Boolean(d?.pid) && process.kill(d.pid, 0);
    } catch {
      alive = false;
    }
    add("Engine bridge for this project", alive, alive ? `port ${d.port}, pid ${d.pid}` : d ? "stale discovery file: the editor that wrote it is gone" : "editor not running for this project", "Open the project in the KIE editor");
  }
  return { ok: checks.every((c) => c.ok), kie_home: kieHome(), checks };
}

/** Engine build toolchain (what tools/build-editor.sh needs), with fixes for macOS and Linux. */
export function buildChecks(add, kieRoot) {
  const mac = platform() === "darwin";
  // Godot 4.8's SConstruct requires Python >= 3.10 and SCons >= 4.4. The python3 that ships
  // with Xcode command line tools is 3.9, which is too old.
  // Same search as tools/lib-python.sh, so the doctor and the build agree on which Python is used.
  const cands = ["python3.13", "python3.12", "python3.11", "python3.10", "python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3", ...["3.13", "3.12", "3.11", "3.10"].map((v) => `/Library/Frameworks/Python.framework/Versions/${v}/bin/python3`)];
  const py = process.env.KIE_PYTHON ?? cands.find((c) => run(c, ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)"]) !== null) ?? "python3";
  const pv = run(py, ["-c", "import sys;print('%d.%d.%d'%sys.version_info[:3])"]);
  const [pa, pb] = (pv ?? "0.0").split(".").map(Number);
  add("Python >= 3.10 (for SCons)", pa > 3 || (pa === 3 && pb >= 10), pv ? `${py} ${pv}` : `${py} not found`, mac ? "install Python from python.org (or: brew install python@3.12); Xcode's python3 is 3.9. tools/build-editor.sh finds it by itself, or set KIE_PYTHON" : "install Python 3.10 or newer");
  const sv = run(py, ["-c", "import SCons, SCons.__init__ as s; print(s.__version__)"]) ?? (run("scons", ["--version"])?.match(/SCons: v?([\d.]+)/)?.[1] ?? null);
  const [sa, sb] = (sv ?? "0.0").split(".").map(Number);
  add("SCons >= 4.4", sa > 4 || (sa === 4 && sb >= 4), sv ?? "not found", `${py} -m pip install --user "scons>=4.4"`);
  add("Python zstandard (scons cache/compression)", Boolean(run(py, ["-c", "import zstandard"]) !== null), "", `${py} -m pip install --user zstandard`);
  if (mac) {
    add("Xcode command line tools", Boolean(run("xcode-select", ["-p"])), run("xcode-select", ["-p"]) ?? "not installed", "xcode-select --install");
    add("C++ compiler (clang)", Boolean(run("clang++", ["--version"])), (run("clang++", ["--version"]) ?? "not found").split("\n")[0], "xcode-select --install");
    const vk = process.env.VULKAN_SDK || run("/bin/sh", ["-c", "ls \"$HOME\"/VulkanSDK/*/macOS/lib/libMoltenVK.dylib 2>/dev/null | head -1"]);
    add("Vulkan SDK / MoltenVK (optional)", true, vk ? `found: ${vk}` : "not found: the build uses vulkan=no and the editor runs on the Compatibility (OpenGL) renderer", "");
  }
  const gb = totalmem() / 2 ** 30;
  const jobs = suggestedJobs(cpus().length, gb);
  add("Build parallelism", true, `${cpus().length} threads, ${gb.toFixed(0)} GB RAM (${arch()}): tools/build-editor.sh will use -j${jobs} (override with KIE_JOBS)`, "");
  try {
    const f = statfsSync(kieRoot);
    const free = (f.bavail * f.bsize) / 2 ** 30;
    add("Free disk >= 20 GB (engine build + cache)", free >= 20, `${free.toFixed(0)} GB free`, "free disk space; the first build and its object cache take about 10-15 GB");
  } catch {
    /* statfs unavailable */
  }
}

/** Compile jobs that fit in memory: Godot's single-compilation-unit build peaks near 1.5 GB per job. */
export function suggestedJobs(threads, memGB) {
  return Math.max(1, Math.min(threads, Math.floor(memGB / 1.5)));
}
