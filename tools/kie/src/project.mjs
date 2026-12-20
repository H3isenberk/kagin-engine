// Locate the Godot project and repository a command operates on.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

export function findUp(start, marker) {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, marker))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Godot project root: the folder with project.godot at or above `start`. Repositories that keep
 * the game in a subfolder (game/, client/...) work too: if nothing is found upwards and exactly
 * one direct subfolder of `start` is a project, that one. Two candidates are never guessed at.
 */
export function findProject(start = process.cwd()) {
  const up = findUp(start, "project.godot");
  if (up) return up;
  try {
    const below = readdirSync(start, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && existsSync(join(start, e.name, "project.godot")));
    return below.length === 1 ? join(resolve(start), below[0].name) : null;
  } catch {
    return null;
  }
}

/**
 * Workspace root: the nearest folder with .kie/ or .git at or above `start` (so a game in a subfolder
 * of a repository keeps its own .kie/), else the project root, else `start`. KIE's own data folder in
 * the home directory (~/.kie) does not make the home directory a workspace.
 */
export function findWorkspace(start = process.cwd()) {
  const own = new Set([join(homedir(), ".kie"), resolve(process.env.KIE_HOME ?? join(homedir(), ".kie"))]);
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git")) || (existsSync(join(dir, ".kie")) && !own.has(join(dir, ".kie")))) return dir;
    if (dirname(dir) === dir) break;
  }
  return findUp(start, "project.godot") ?? resolve(start);
}

export function gitHead(dir) {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

export function kieDir(workspace) {
  return join(workspace, ".kie");
}

export function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

export function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve `p` (relative to `workspace`, or absolute) and require that it stays inside the
 * workspace after following symlinks. Throws otherwise. Used for every path a tool accepts.
 */
export function insideWorkspace(workspace, p) {
  const base = realpathSync(workspace);
  const abs = resolve(base, p);
  let real;
  try {
    real = realpathSync(abs);
  } catch {
    // Not created yet: check the nearest existing parent.
    let d = dirname(abs);
    while (!existsSync(d) && dirname(d) !== d) d = dirname(d);
    real = join(realpathSync(d), abs.slice(d.length));
  }
  if (real !== base && !real.startsWith(base + "/")) throw new Error(`Path is outside the workspace: ${p}`);
  return real;
}
