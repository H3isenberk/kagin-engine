// Backup and recovery: a verified git bundle of every ref plus KIE's project state that
// Git does not track (knowledge, scenarios, baselines, history). Local only; nothing is uploaded.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { packTarGz, unpackTarGz } from "../skills/tar.mjs";
import { kieHome } from "../skills/skills.mjs";
import { recordHistory } from "../knowledge/knowledge.mjs";

const git = (dir, args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 30 });
// Caches are rebuilt on demand, so they are not backed up.
const SKIP = /^\.kie\/(index|metrics|tasks|context\/sessions|sim\/results)(\/|$)/;

function walk(dir, base, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const rel = relative(base, p).split("\\").join("/");
    if (SKIP.test(rel)) continue;
    if (e.isDirectory()) walk(p, base, out);
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

export function backup(workspace, { dest = join(kieHome(), "backups") } = {}) {
  workspace = resolve(workspace);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = join(dest, `${basename(workspace)}-${stamp}`);
  mkdirSync(dir, { recursive: true });
  const out = { dir, workspace, created: new Date().toISOString(), git: null, kie_files: 0 };
  if (existsSync(join(workspace, ".git"))) {
    const bundle = join(dir, "repo.bundle");
    git(workspace, ["bundle", "create", bundle, "--all"]);
    git(workspace, ["bundle", "verify", bundle]);
    out.git = { bundle, head: git(workspace, ["rev-parse", "HEAD"]).trim(), refs: git(workspace, ["for-each-ref", "--format=%(refname)"]).trim().split("\n").length, sha256: createHash("sha256").update(readFileSync(bundle)).digest("hex") };
    const dirty = git(workspace, ["status", "--porcelain"]).trim();
    out.git.uncommitted_changes = dirty ? dirty.split("\n").length : 0;
  }
  const files = walk(join(workspace, ".kie"), workspace);
  writeFileSync(join(dir, "kie-state.tar.gz"), packTarGz(files.map((f) => ({ path: f, data: readFileSync(join(workspace, f)) }))));
  out.kie_files = files.length;
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(out, null, 2));
  recordHistory(workspace, { kind: "backup", dir, head: out.git?.head ?? null });
  return out;
}

export function listBackups({ dest = join(kieHome(), "backups") } = {}) {
  if (!existsSync(dest)) return [];
  return readdirSync(dest)
    .map((d) => {
      try {
        return { name: d, ...JSON.parse(readFileSync(join(dest, d, "manifest.json"), "utf8")) };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.created.localeCompare(a.created));
}

/** Restore into a NEW folder (never over an existing one): clone the bundle, unpack KIE state. */
export function restore(backupDir, target) {
  const m = JSON.parse(readFileSync(join(backupDir, "manifest.json"), "utf8"));
  target = resolve(target);
  if (existsSync(target) && readdirSync(target).length) throw new Error(`${target} exists and is not empty; restore only into a new folder.`);
  if (m.git) {
    const sha = createHash("sha256").update(readFileSync(m.git.bundle)).digest("hex");
    if (sha !== m.git.sha256) throw new Error("Bundle checksum does not match the manifest.");
    execFileSync("git", ["clone", "-q", m.git.bundle, target], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      // Keep the original head (the default branch of the bundle may differ).
      execFileSync("git", ["-C", target, "checkout", "-q", m.git.head], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      /* head already checked out */
    }
  } else mkdirSync(target, { recursive: true });
  for (const f of unpackTarGz(readFileSync(join(backupDir, "kie-state.tar.gz")))) {
    const p = join(target, f.path);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, f.data);
  }
  return { target, head: m.git?.head ?? null, kie_files: m.kie_files };
}

export const backupSize = (dir) => readdirSync(dir).reduce((s, f) => s + statSync(join(dir, f)).size, 0);
