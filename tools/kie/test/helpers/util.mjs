import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { cpSync, existsSync, mkdtempSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const KIE_TOOL = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const KIE_ROOT = resolve(KIE_TOOL, "..", "..");
export const KIE_BIN = join(KIE_TOOL, "bin", "kie.mjs");
export const FIXTURES = join(KIE_ROOT, "tests", "fixtures");

export const tmp = (prefix = "kie-test-") => mkdtempSync(join(tmpdir(), prefix));

export function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// What KIE writes into a project while it is used: someone may have tried the sample game first.
const GENERATED = /\/\.kie\/(index|metrics|chronos|reports|tasks|context\/|sim\/|blender|history\.jsonl)/;

/** Copy a fixture into a fresh git repository, without what earlier runs left in it. */
export function fixtureRepo(name) {
  const dir = join(tmp(), name);
  cpSync(join(FIXTURES, name), dir, { recursive: true, filter: (s) => !s.includes(`${name}/.godot`) && !GENERATED.test(s) });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "fixture");
  return dir;
}

export function writeFiles(dir, files) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}

/** The KIE-built Godot editor, if this machine has one. */
export function godotBinary() {
  if (process.env.KIE_GODOT) return process.env.KIE_GODOT;
  const bin = join(KIE_ROOT, "upstream", "godot", "bin");
  if (!existsSync(bin)) return null;
  const all = readdirSync(bin).filter((x) => /^godot\..*editor.*(x86_64|arm64|universal)(\.mono)?$/.test(x));
  const f = all.find((x) => x.endsWith(".mono")) ?? all[0];
  return f ? join(bin, f) : null;
}

export function mcpClient(cwd, env = {}) {
  const child = spawn(process.execPath, [KIE_BIN, "mcp"], { cwd, stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, ...env } });
  const pending = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    pending.get(m.id)?.(m);
    pending.delete(m.id);
  });
  const request = (method, params) =>
    new Promise((res) => {
      const n = ++id;
      pending.set(n, res);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
    });
  const call = async (name, args = {}) => {
    const r = await request("tools/call", { name, arguments: args });
    if (r.error) throw new Error(r.error.message);
    return { isError: r.result.isError, text: r.result.content[0].text };
  };
  return { child, request, call, close: () => child.kill() };
}
