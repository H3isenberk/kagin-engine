// Model recipes: a 3D model described as data (parts, sizes, how they are attached), never as code.
// KIE checks the whole recipe before Blender starts and reports every mistake at once with its
// place, because precise error feedback is what improves AI-built models most.
//
// {
//   "name": "watchtower", "category": "building", "size": [4, 4, 9],          optional target size in metres
//   "params": { "height": 6 },                                                numbers usable as "=height/2"
//   "materials": { "wood": { "color": "#7a5a3a", "roughness": 0.85 } },        or names from .kie/style.json
//   "parts": [
//     { "id": "floor", "shape": "box", "size": [4, 4, 0.3], "material": "stone" },
//     { "id": "leg", "shape": "box", "size": [0.3, 0.3, "=height"], "material": "wood",
//       "on": { "part": "floor", "side": "top", "offset": [1.6, 1.6, 0] }, "mirror": ["x", "y"] }
//   ]
// }
// Axes: x right, y back (the front faces -y), z up. The ground is z = 0.
import { compileExpr } from "../genesis/expr.mjs";

export const LIMITS = { parts: 400, instances: 2000, cuts: 24, segments: 128, size: 500, points: 128 };
const SIDES = new Set(["center", "top", "bottom", "left", "right", "front", "back"]);
const OPPOSITE = { x: { left: "right", right: "left" }, y: { front: "back", back: "front" }, z: { top: "bottom", bottom: "top" } };
const axisOf = (s) => (s === "left" || s === "right" ? "x" : s === "front" || s === "back" ? "y" : s === "top" || s === "bottom" ? "z" : null);

// Fields per shape: vec3 = three positive sizes, pos = positive number, int = count, optional with "?".
export const SHAPES = {
  box: { size: "vec3" },
  wedge: { size: "vec3" },                                    // a ramp: full height at the back, zero at the front
  gable: { size: "vec3" },                                    // a pitched roof, ridge along x
  cylinder: { radius: "pos", height: "pos", segments: "int?" },
  cone: { radius: "pos", top_radius: "nonneg?", height: "pos", segments: "int?" },
  tube: { radius: "pos", thickness: "pos", height: "pos", segments: "int?" },
  sphere: { radius: "pos", segments: "int?" },
  dome: { radius: "pos", segments: "int?" },
  extrude: { points: "poly", depth: "pos" },                  // outline in x/z, pushed along y
  lathe: { points: "profile", segments: "int?" },             // [radius, height] pairs turned around z
  beam: { from: "point", to: "point", width: "pos", depth: "pos?", round: "bool?" },
};
const COMMON = new Set(["id", "shape", "material", "at", "on", "anchor", "rotate", "mirror", "repeat", "around", "cut", "bevel", "smooth", "free", "note"]);
const TOP = new Set(["schema", "name", "category", "size", "params", "materials", "parts", "max_tris", "ground", "note"]);
const near = (word, list) => {
  const d = (a, b) => { const m = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]); for (let j = 1; j <= b.length; j++) m[0][j] = j; for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return m[a.length][b.length]; };
  const best = [...list].map((x) => [d(String(word).toLowerCase(), x), x]).sort((a, b) => a[0] - b[0])[0];
  return best && best[0] <= Math.max(2, Math.floor(best[1].length / 3)) ? ` Did you mean "${best[1]}"?` : ` Known: ${[...list].join(", ")}.`;
};

export class RecipeError extends Error {
  constructor(problems) {
    super(`The recipe has ${problems.length} problem(s):\n${problems.slice(0, 40).map((p) => `- ${p}`).join("\n")}${problems.length > 40 ? `\n- and ${problems.length - 40} more` : ""}`);
    this.problems = problems;
  }
}

/**
 * Check a recipe and turn it into plain numbers. `style` = { materials } shared by all models of a
 * project. Throws a RecipeError that lists every problem. Returns what Blender needs.
 */
export function resolveRecipe(recipe, { params: overrides = {}, style = {} } = {}) {
  const bad = [];
  const err = (where, msg) => bad.push(`${where}: ${msg}`);
  if (!recipe || typeof recipe !== "object" || Array.isArray(recipe)) throw new RecipeError(["recipe: must be an object"]);
  for (const k of Object.keys(recipe)) if (!TOP.has(k)) err(k, `unknown field.${near(k, TOP)}`);
  if (typeof recipe.name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(recipe.name)) err("name", "letters, digits, _ and - only (it becomes a file name)");
  const env = {};
  for (const [k, v] of Object.entries(recipe.params ?? {})) if (typeof v !== "number" || !Number.isFinite(v)) err(`params.${k}`, "must be a number"); else env[k] = v;
  for (const [k, v] of Object.entries(overrides)) if (!Object.hasOwn(env, k)) err(`params.${k}`, `the recipe has no such parameter.${near(k, Object.keys(env))}`); else if (typeof v !== "number" || !Number.isFinite(v)) err(`params.${k}`, "must be a number"); else env[k] = v;

  const num = (v, where, { min = -LIMITS.size, max = LIMITS.size, int = false } = {}) => {
    let x = v;
    if (typeof v === "string") {
      if (!v.startsWith("=")) return err(where, `"${v}" is text; write a number, or a formula that starts with = (for example "=height/2")`), 0;
      try { const e = compileExpr(v.slice(1)); if (e.names.has("$rand")) throw new Error("rand() is not allowed in a recipe"); x = e.fn(env); } catch (e) { return err(where, `${e.message}${Object.keys(env).length ? ` (parameters: ${Object.keys(env).join(", ")})` : ""}`), 0; }
    }
    if (typeof x !== "number" || !Number.isFinite(x)) return err(where, "must be a number"), 0;
    if (int && !Number.isInteger(x)) return err(where, `must be a whole number, got ${x}`), 0;
    if (x < min || x > max) return err(where, `${+x.toFixed(6)} is outside ${min} to ${max}`), 0;
    return x;
  };
  const vec = (v, where, o) => (Array.isArray(v) && v.length === 3 ? v.map((x, i) => num(x, `${where}[${i}]`, o)) : (err(where, "must be three numbers [x, y, z]"), [0, 0, 0]));
  const side = (s, where) => {
    const parts = String(s).split("-");
    const ok = parts.every((x) => SIDES.has(x)) && new Set(parts.map(axisOf)).size === parts.length;
    if (!ok) err(where, `"${s}" is not a side. Use top, bottom, left, right, front, back, center, or a corner such as top-front-left.`);
    return ok ? parts : ["center"];
  };

  const mats = {};
  const known = { ...(style.materials ?? {}), ...(recipe.materials ?? {}) };
  for (const [k, m] of Object.entries(known)) {
    const w = `materials.${k}`;
    if (!m || typeof m !== "object") { err(w, "must be an object with a color"); continue; }
    for (const f of Object.keys(m)) if (!["color", "roughness", "metallic", "emission", "note"].includes(f)) err(`${w}.${f}`, `unknown field.${near(f, ["color", "roughness", "metallic", "emission"])}`);
    if (!/^#[0-9a-f]{6}$/i.test(m.color ?? "")) err(`${w}.color`, 'must look like "#7a5a3a"');
    mats[k] = { color: m.color, roughness: num(m.roughness ?? 0.8, `${w}.roughness`, { min: 0, max: 1 }), metallic: num(m.metallic ?? 0, `${w}.metallic`, { min: 0, max: 1 }), emission: num(m.emission ?? 0, `${w}.emission`, { min: 0, max: 100 }) };
  }

  const parts = Array.isArray(recipe.parts) ? recipe.parts : [];
  if (!parts.length) err("parts", "a model needs at least one part");
  if (parts.length > LIMITS.parts) err("parts", `at most ${LIMITS.parts} parts`);
  const ids = new Set();
  const used = new Set();
  parts.forEach((p, i) => { if (p && typeof p.id === "string") { if (ids.has(p.id)) err(`parts[${i}].id`, `"${p.id}" is used twice`); ids.add(p.id); } });

  const shape = (p, where, deps) => {
    const spec = SHAPES[p.shape];
    if (!spec) return err(`${where}.shape`, `"${p.shape}" is not a shape.${near(p.shape ?? "", Object.keys(SHAPES))}`), {};
    const o = { shape: p.shape };
    for (const [f, kind] of Object.entries(spec)) {
      const opt = kind.endsWith("?"), k = kind.replace("?", ""), v = p[f], w = `${where}.${f}`;
      if (v === undefined) { if (!opt) err(w, `${p.shape} needs "${f}"`); continue; }
      if (k === "vec3") o[f] = vec(v, w, { min: 0.001 });
      else if (k === "pos") o[f] = num(v, w, { min: 0.001 });
      else if (k === "nonneg") o[f] = num(v, w, { min: 0 });
      else if (k === "int") o[f] = num(v, w, { min: 3, max: LIMITS.segments, int: true });
      else if (k === "bool") o[f] = v === true;
      else if (k === "point") o[f] = point(v, w, deps);
      else {
        if (!Array.isArray(v) || v.length < (k === "poly" ? 3 : 2) || v.length > LIMITS.points || v.some((q) => !Array.isArray(q) || q.length !== 2)) { err(w, `must be a list of ${k === "poly" ? "at least 3 [x, z]" : "at least 2 [radius, height]"} pairs`); continue; }
        o[f] = v.map((q, j) => [num(q[0], `${w}[${j}][0]`, k === "profile" ? { min: 0 } : {}), num(q[1], `${w}[${j}][1]`)]);
        if (k === "poly" && Math.abs(area(o[f])) < 1e-6) err(w, "the outline encloses no area");
        if (k === "poly" && crosses(o[f])) err(w, "the outline crosses itself");
      }
    }
    if (p.shape === "tube" && o.thickness >= o.radius) err(`${where}.thickness`, "must be smaller than the radius");
    return o;
  };
  const point = (v, where, deps) => {
    if (Array.isArray(v)) return { xyz: vec(v, where) };
    if (!v || typeof v !== "object") return err(where, 'must be [x, y, z] or { "part": "leg", "side": "top" }'), { xyz: [0, 0, 0] };
    return attach(v, where, deps);
  };
  const attach = (v, where, deps) => {
    for (const k of Object.keys(v)) if (!["part", "side", "offset", "sink"].includes(k)) err(`${where}.${k}`, `unknown field.${near(k, ["part", "side", "offset", "sink"])}`);
    if (!ids.has(v.part)) err(`${where}.part`, `there is no part "${v.part}".${near(v.part ?? "", ids)}`);
    else deps.push(v.part);
    return { part: v.part, side: side(v.side ?? "top", `${where}.side`), offset: v.offset === undefined ? [0, 0, 0] : vec(v.offset, `${where}.offset`), sink: num(v.sink ?? 0, `${where}.sink`, { min: 0, max: 10 }) };
  };

  let instances = 0;
  const out = parts.map((p, i) => {
    const w = `parts[${i}]${typeof p?.id === "string" ? ` (${p.id})` : ""}`;
    if (!p || typeof p !== "object") return err(w, "must be an object"), null;
    if (typeof p.id !== "string" || !/^[a-z0-9_-]{1,48}$/i.test(p.id)) err(`${w}.id`, "every part needs a short name (letters, digits, _ and -)");
    const spec = SHAPES[p.shape] ?? {};
    for (const k of Object.keys(p)) if (p[k] !== undefined && !COMMON.has(k) && !Object.hasOwn(spec, k)) err(`${w}.${k}`, `${p.shape ?? "this part"} has no field "${k}".${near(k, [...Object.keys(spec), ...COMMON])}`);
    const deps = [];
    const o = { id: p.id, ...shape(p, w, deps), deps };
    if (p.material === undefined) err(`${w}.material`, `needs a material. Known: ${Object.keys(known).join(", ") || "none yet: add some to materials"}`);
    else if (!mats[p.material]) { if (!known[p.material]) err(`${w}.material`, `"${p.material}" is not defined.${near(p.material, Object.keys(known))}`); } else used.add(p.material);
    o.material = p.material;
    if (p.at !== undefined && p.on !== undefined) err(w, 'use "at" (a fixed place) or "on" (attached to a part), not both');
    if (p.shape === "beam" && (p.at !== undefined || p.on !== undefined || p.rotate !== undefined)) err(w, "a beam is placed by from and to only");
    if (p.on !== undefined) o.on = p.on && typeof p.on === "object" ? attach(p.on, `${w}.on`, deps) : (err(`${w}.on`, 'must be { "part": ..., "side": ... }'), null);
    else if (p.shape !== "beam") o.at = p.at === undefined ? [0, 0, 0] : vec(p.at, `${w}.at`);
    // By default a part touches with the side that faces its parent; a free-standing one with its bottom.
    o.anchor = p.anchor !== undefined ? side(p.anchor, `${w}.anchor`) : o.on ? [OPPOSITE[axisOf(o.on.side[0])]?.[o.on.side[0]] ?? "center"] : ["bottom"];
    o.rotate = p.rotate === undefined ? [0, 0, 0] : vec(p.rotate, `${w}.rotate`, { min: -360, max: 360 });
    o.mirror = p.mirror ?? [];
    if (!Array.isArray(o.mirror) || o.mirror.some((a) => !["x", "y"].includes(a)) || new Set(o.mirror).size !== o.mirror.length) err(`${w}.mirror`, 'must be ["x"], ["y"] or ["x", "y"]');
    if (p.repeat !== undefined && p.around !== undefined) err(w, 'use "repeat" (a row or grid) or "around" (a circle), not both');
    if (p.repeat !== undefined) {
      const c = p.repeat?.count, s = p.repeat?.step;
      o.repeat = { count: Array.isArray(c) ? c.map((x, j) => num(x, `${w}.repeat.count[${j}]`, { min: 1, max: 500, int: true })) : [num(c, `${w}.repeat.count`, { min: 1, max: 500, int: true }), 1, 1], step: vec(s, `${w}.repeat.step`) };
      if (o.repeat.count.length !== 3) err(`${w}.repeat.count`, "a number (along step) or [nx, ny, nz]");
      o.repeat.line = !Array.isArray(c);
    }
    if (p.around !== undefined) o.around = { count: num(p.around?.count, `${w}.around.count`, { min: 1, max: 500, int: true }), center: p.around?.center === undefined ? [0, 0, 0] : vec(p.around.center, `${w}.around.center`) };
    const n = (o.repeat ? o.repeat.count.reduce((a, b) => a * b, 1) : o.around ? o.around.count : 1) * 2 ** (Array.isArray(o.mirror) ? o.mirror.length : 0);
    instances += n;
    o.bevel = num(p.bevel ?? 0, `${w}.bevel`, { min: 0, max: 5 });
    o.smooth = p.smooth ?? ["cylinder", "cone", "tube", "sphere", "dome", "lathe"].includes(p.shape);
    o.free = p.free === true;
    o.cut = (p.cut ?? []).map((c, j) => {
      const cw = `${w}.cut[${j}]`;
      if (!c || c.shape === "beam") return err(cw, "a cut is a shape with a size and \"at\" (beams cannot cut)"), null;
      for (const k of Object.keys(c)) if (!["shape", "at", "rotate", "note"].includes(k) && !Object.hasOwn(SHAPES[c.shape] ?? {}, k)) err(`${cw}.${k}`, `unknown field.${near(k, [...Object.keys(SHAPES[c.shape] ?? {}), "at", "rotate"])}`);
      return { ...shape(c, cw, []), at: c.at === undefined ? [0, 0, 0] : vec(c.at, `${cw}.at`), rotate: c.rotate === undefined ? [0, 0, 0] : vec(c.rotate, `${cw}.rotate`, { min: -360, max: 360 }) };
    });
    if (o.cut.length > LIMITS.cuts) err(`${w}.cut`, `at most ${LIMITS.cuts} cuts`);
    return o;
  });
  if (instances > LIMITS.instances) err("parts", `${instances} copies in total; the limit is ${LIMITS.instances}`);

  // Parents before children; a loop has no starting point.
  const order = [], state = new Map(), byId = new Map(out.filter(Boolean).map((p) => [p.id, p]));
  const visit = (id, trail) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) return void err("parts", `parts are attached in a loop: ${[...trail.slice(trail.indexOf(id)), id].join(" -> ")}`);
    state.set(id, 1);
    for (const d of byId.get(id)?.deps ?? []) if (byId.has(d)) visit(d, [...trail, id]);
    state.set(id, 2);
    order.push(byId.get(id));
  };
  for (const id of byId.keys()) visit(id, []);
  const size = recipe.size === undefined ? null : vec(recipe.size, "size", { min: 0.001 });
  const maxTris = recipe.max_tris === undefined ? null : num(recipe.max_tris, "max_tris", { min: 12, max: 2_000_000, int: true });
  if (bad.length) throw new RecipeError(bad);
  return { name: recipe.name, category: recipe.category ?? "prop", size, max_tris: maxTris, ground: recipe.ground !== false, params: env, parts: order.map(({ deps, ...p }) => p), materials: Object.fromEntries([...used].map((k) => [k, mats[k]])), off_style: style.materials ? [...used].filter((k) => recipe.materials?.[k]) : [], instances };
}

const area = (p) => p.reduce((s, [x, y], i) => { const [a, b] = p[(i + 1) % p.length]; return s + x * b - a * y; }, 0) / 2;
function crosses(p) {
  const c = (a, b, q) => Math.sign((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]));
  for (let i = 0; i < p.length; i++) for (let j = i + 2; j < p.length; j++) {
    if (i === 0 && j === p.length - 1) continue;
    const [a, b, d, e] = [p[i], p[i + 1], p[j], p[(j + 1) % p.length]];
    if (c(a, b, d) * c(a, b, e) < 0 && c(d, e, a) * c(d, e, b) < 0) return true;
  }
  return false;
}
