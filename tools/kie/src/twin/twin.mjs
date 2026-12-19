// KIE Digital Twin: isolated, headless, deterministic experimental instances of a project's
// simulation, started from saved state snapshots. KIE does not assume any game can be cloned:
// a project opts in with an adapter file, .kie/twin.json, and implements the snapshot args.
//
// .kie/twin.json:
// {
//   "name": "realm",
//   "scene": "res://sim/realm/realm_runner.tscn",
//   "ticks_arg": "frames",                       // how ticks are passed (--kie-frames)
//   "snapshot": { "in": "--kie-snapshot-in", "out": "--kie-snapshot-out", "at": "--kie-snapshot-at" },
//   "params": { "tax_rate": { "type": "number", "min": 0, "max": 0.6 }, "granary": { "type": "boolean" } },
//   "metrics": ["population", "deaths"],
//   "timeout_s": 120
// }
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runScenario } from "../sim/sim.mjs";

export function loadAdapter(workspace) {
  const p = join(workspace, ".kie", "twin.json");
  if (!existsSync(p)) throw new Error("This project has no Digital Twin adapter (.kie/twin.json). See docs/SDK.md, Digital Twin.");
  const a = JSON.parse(readFileSync(p, "utf8"));
  for (const k of ["name", "scene", "snapshot", "params"]) if (!a[k]) throw new Error(`.kie/twin.json is missing "${k}"`);
  return a;
}

/** Reject unknown parameters and out-of-range values before anything runs. */
export function validateParams(adapter, params = {}) {
  const errors = [];
  for (const [k, v] of Object.entries(params)) {
    const spec = adapter.params[k];
    if (!spec) {
      errors.push(`unknown parameter ${k} (allowed: ${Object.keys(adapter.params).join(", ")})`);
      continue;
    }
    if (spec.type === "number" && (typeof v !== "number" || !Number.isFinite(v))) errors.push(`${k} must be a number`);
    if (spec.type === "integer" && !Number.isInteger(v)) errors.push(`${k} must be an integer`);
    if (spec.type === "boolean" && typeof v !== "boolean") errors.push(`${k} must be true or false`);
    if (spec.type === "enum" && !(spec.values ?? []).includes(v)) errors.push(`${k} must be one of ${(spec.values ?? []).join(", ")}`);
    if (typeof v === "number" && spec.min !== undefined && v < spec.min) errors.push(`${k}=${v} is below ${spec.min}`);
    if (typeof v === "number" && spec.max !== undefined && v > spec.max) errors.push(`${k}=${v} is above ${spec.max}`);
  }
  if (errors.length) throw new Error(`Invalid twin parameters: ${errors.join("; ")}`);
}

const snapDir = (ws) => join(ws, ".kie", "twin", "snapshots");

/** Run from the initial state to `at` ticks and save a snapshot there. */
export async function createSnapshot(workspace, { name, seed = 1, params = {}, at, godot } = {}) {
  const a = loadAdapter(workspace);
  validateParams(a, params);
  if (!Number.isInteger(at) || at < 0) throw new Error("at must be a tick number");
  mkdirSync(snapDir(workspace), { recursive: true });
  const file = join(snapDir(workspace), `${name ?? `${a.name}-seed${seed}-t${at}`}.snap`);
  const r = await runScenario(workspace, {
    name: `twin-snapshot-${a.name}`,
    scene: a.scene,
    frames: at,
    seeds: [seed],
    params: Object.fromEntries(Object.entries(params).map(([k, v]) => [k, [v]])),
    ...(a.fixed_fps ? { fixed_fps: a.fixed_fps } : {}),
    timeout_s: a.timeout_s ?? 120,
    extra_args: [`${a.snapshot.out}=${file}`],
  }, { godot });
  if (!existsSync(file)) throw new Error(`The project did not write a snapshot (${r.groups[0]?.errors?.join("; ") || "no error output"}).`);
  return { snapshot: file, seed, params, at, run_ok: r.ok };
}

/**
 * Run independent instances from a snapshot. Each (seed, params) is its own process: full
 * isolation. Using the snapshot's own seed continues the original timeline exactly; other
 * seeds branch it.
 */
export async function runFromSnapshot(workspace, { snapshot, ticks, seeds = [1], params = {}, world = false, godot, jobs, ephemeral = false } = {}) {
  const a = loadAdapter(workspace);
  const grid = {};
  for (const [k, v] of Object.entries(params)) {
    const vals = Array.isArray(v) ? v : [v];
    for (const x of vals) validateParams(a, { [k]: x });
    grid[k] = vals;
  }
  if (!existsSync(snapshot)) throw new Error(`No snapshot ${snapshot}`);
  return runScenario(workspace, {
    name: `twin-${a.name}`,
    scene: a.scene,
    frames: ticks,
    seeds,
    params: grid,
    ...(a.fixed_fps ? { fixed_fps: a.fixed_fps } : {}),
    timeout_s: a.timeout_s ?? 120,
    world,
    extra_args: [`${a.snapshot.in}=${resolve(snapshot)}`],
  }, { godot, jobs, ephemeral });
}

/** Compare two result groups metric by metric (means, absolute and relative difference). */
export function compareGroups(a, b, metrics = null) {
  const names = metrics ?? [...new Set([...Object.keys(a.metrics), ...Object.keys(b.metrics)])];
  return names.map((m) => {
    const x = a.metrics[m]?.mean;
    const y = b.metrics[m]?.mean;
    return { metric: m, a: x ?? null, b: y ?? null, diff: x !== undefined && y !== undefined ? +(y - x).toFixed(6) : null, relative: x && y !== undefined ? +((y - x) / Math.abs(x)).toFixed(4) : null };
  });
}
