// KIE Model Studio: check, look at and build recipe models; look at any .blend or .glb.
// The recipe is validated here (recipe.mjs); Blender builds, measures and renders it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { budgetFor } from "../blender/assets.mjs";
import { checkSource, checkTarget, resolvePath, runOp } from "../blender/blender.mjs";
import { recordHistory } from "../knowledge/knowledge.mjs";
import { findProject, insideWorkspace } from "../project.mjs";
import { RecipeError, resolveRecipe } from "./recipe.mjs";

const MAX_BYTES = 2 * 1024 * 1024;
const shots = (ws) => join(ws, ".kie", "blender", "looks");
const KEEP = 40;
/** The picture's path: one per content, so two agents never see each other's model. Old ones go. */
function picture(ws, name, hash) {
  const d = shots(ws);
  mkdirSync(d, { recursive: true });
  const old = readdirSync(d).filter((f) => /-[0-9a-f]{8}\.jpg$/.test(f)).map((f) => [statSync(join(d, f), { throwIfNoEntry: false })?.mtimeMs ?? 0, f]).sort((a, b) => b[0] - a[0]);
  for (const [, f] of old.slice(KEEP)) rmSync(join(d, f), { force: true });
  return join(d, `${safe(name)}-${hash.slice(0, 8)}.jpg`);
}
const safe = (n) => n.replace(/[^\w.-]+/g, "-").slice(0, 80);

/** Materials every model of the project shares: .kie/style.json { "materials": { name: {color, roughness, metallic, emission} } }. */
export function loadStyle(ws) {
  const p = join(ws, ".kie", "style.json");
  if (!existsSync(p)) return {};
  try {
    const s = JSON.parse(readFileSync(p, "utf8"));
    if (!s || typeof s !== "object" || (s.materials !== undefined && typeof s.materials !== "object")) throw new Error("materials must be an object");
    return s;
  } catch (e) {
    throw new Error(`.kie/style.json: ${e.message}`);
  }
}

export function readRecipe(ws, file) {
  const abs = resolvePath(ws, file);
  insideWorkspace(ws, abs);
  if (!abs.endsWith(".json")) throw new Error("A recipe is a .json file (suggested: art/<name>.model.json)");
  if (!existsSync(abs)) throw new Error(`${file} does not exist.`);
  if (statSync(abs).size > MAX_BYTES) throw new Error(`${file} is larger than 2 MB.`);
  try {
    return JSON.parse(readFileSync(abs, "utf8"));
  } catch (e) {
    throw new RecipeError([`${basename(abs)} is not valid JSON: ${e.message}`]);
  }
}

function prepare(ws, { file = null, recipe = null, params = {}, profile = "intel-mbp-2019-dev" }) {
  if (!file === !recipe) throw new Error("give a recipe file or a recipe object (one of them)");
  const raw = recipe ?? readRecipe(ws, file);
  const spec = resolveRecipe(raw, { params, style: loadStyle(ws) });
  const budget = budgetFor(ws, profile, spec.category);
  if (spec.max_tris === null) spec.max_tris = budget.tris;
  return { spec, draw_calls: budget.draw_calls, hash: createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 16) };
}

async function run(ws, { spec, hash, draw_calls }, extra) {
  const tmp = join(ws, ".kie", "blender", "tmp");
  mkdirSync(tmp, { recursive: true });
  const r = await runOp("model", { recipe: spec, recipe_hash: hash, sheet: picture(ws, spec.name, hash), tmp_root: tmp, ...extra });
  const rel = (p) => relative(ws, p).split(sep).join("/");
  if (r.look) r.look.image = rel(r.look.image);
  if (spec.off_style.length) r.problems.push({ severity: "info", kind: "own-material", message: `uses its own version of ${spec.off_style.join(", ")} instead of, or beside, the project's .kie/style.json: it may not match the other models` });
  if (r.materials.length > draw_calls) r.problems.push({ severity: "info", kind: "draw-calls", message: `${r.materials.length} materials mean ${r.materials.length} draw calls per copy; the budget for ${spec.category} is ${draw_calls}. Use fewer materials, or bake them into one (blender_bake)` });
  r.params = spec.params;
  r.ok = r.errors === 0;
  return r;
}

/** Build in memory, measure and render. Writes only the picture (.kie/blender/looks). */
export async function checkModel(ws, o) {
  return run(ws, prepare(ws, o), {});
}

/** Check, then export. Nothing is written to the project while the model has errors (unless allow_problems). */
export async function buildModel(ws, { target, save_blend = null, allow_problems = false, ...o }) {
  if (!target && !save_blend) throw new Error("give a target (res://….glb) and/or save_blend");
  const p = prepare(ws, o);
  const { spec, hash } = p;
  const t = target ? checkTarget(ws, target) : null;
  let blend = null;
  if (save_blend) {
    blend = resolvePath(ws, save_blend);
    if (!blend.toLowerCase().endsWith(".blend")) throw new Error("save_blend must end in .blend");
    checkTarget(ws, blend.replace(/\.blend$/i, ".glb")); // same confinement as exports
    if (existsSync(blend)) throw new Error(`${save_blend} exists and may hold somebody's edits: choose another name or remove it first`);
    mkdirSync(dirname(blend), { recursive: true });
  }
  const r = await run(ws, p, { target: t?.abs, format: t?.format, save_blend: blend, allow_problems });
  if (!r.not_exported) recordHistory(ws, { kind: "blender", event: "model", name: spec.name, recipe: o.file ?? null, recipe_hash: hash, target: t ? relative(ws, t.abs).split(sep).join("/") : null, tris: r.tris, errors: r.errors });
  const proj = findProject(ws);
  if (t && r.export && proj) r.res_path = `res://${relative(proj, t.abs).split(sep).join("/")}`;
  return r;
}

/** Four views of an existing .blend or .glb/.gltf in one picture. Read-only. */
export async function look(ws, path, { objects = null } = {}) {
  const abs = resolvePath(ws, path);
  const isBlend = abs.toLowerCase().endsWith(".blend");
  if (isBlend) checkSource(ws, abs);
  else {
    checkTarget(ws, abs);
    if (!existsSync(abs)) throw new Error(`${path} does not exist.`);
  }
  const tmp = join(ws, ".kie", "blender", "tmp");
  mkdirSync(tmp, { recursive: true });
  const sheet = picture(ws, basename(abs), createHash("sha256").update(readFileSync(abs)).update(JSON.stringify(objects)).digest("hex"));
  const r = await runOp("look", { gltf: isBlend ? null : abs, objects, sheet, tmp_root: tmp }, { blend: isBlend ? abs : null });
  r.look.image = relative(ws, sheet).split(sep).join("/");
  return r;
}

/** Recipes in the workspace (art/**.model.json and the like), at most 200. */
export function listRecipes(ws) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > 6 || out.length >= 200) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (e.isDirectory()) walk(join(d, e.name), depth + 1);
      else if (e.name.endsWith(".model.json")) out.push(relative(ws, join(d, e.name)).split(sep).join("/"));
    }
  };
  walk(ws, 0);
  return out.sort();
}

export function renderModel(r) {
  const L = [`${r.name ?? "look"}: ${r.size_m.join(" x ")} m${r.tris === undefined ? `, ${r.object_count} object(s)` : `, ${r.tris} triangles, ${r.parts} parts (${r.copies} copies), ${r.materials.length} material(s)`}`];
  for (const p of r.problems ?? []) L.push(`${p.severity.toUpperCase().padEnd(8)} ${p.message}`);
  if (r.problems && !r.problems.length) L.push("No problems found.");
  if (r.not_exported) L.push(`NOT EXPORTED: ${r.not_exported}`);
  if (r.export) L.push(`Exported ${r.res_path ?? r.export.path} (${Math.round(r.export.bytes / 1024)} KB${r.export.changed ? "" : ", unchanged"})`);
  if (r.blend) L.push(`Saved ${r.blend}`);
  if (r.look) L.push(`Picture: ${r.look.image}  (${r.look.layout.views.join(" | ")}${r.look.person_for_scale ? "; the blue figure is 1.75 m tall" : ""})`);
  return L.join("\n");
}
