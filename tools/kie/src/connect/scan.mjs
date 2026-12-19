// Reads a Godot project's scripts and finds what runs the game: the class whose method advances
// the simulation, how it is created, and code that would make two equal runs differ.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const SKIP = /^(\.|addons$|node_modules$|build$|kie$)/;
const STEP = [["step", 10], ["tick", 10], ["advance", 9], ["simulate", 9], ["sim_step", 10], ["sim_tick", 10], ["process_turn", 9], ["next_turn", 9], ["end_turn", 8], ["next_day", 9], ["advance_day", 9], ["advance_turn", 9], ["process_tick", 9], ["process_day", 9], ["simulate_step", 9], ["simulate_tick", 9], ["run_tick", 8], ["do_tick", 8], ["on_tick", 5], ["update", 3]];
const FRAME = ["_physics_process", "_process"];
const SETUP = ["new_game", "start_game", "start_new_game", "init_game", "setup", "initialize", "generate", "reset"];

/** Split "a: int = 3, b := Vector2(1, 2)" at commas outside brackets. */
export function splitArgs(s) {
  const out = []; let d = 0, q = null, cur = "";
  for (const c of s) {
    if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if ("([{".includes(c)) d++; else if (")]}".includes(c)) d--;
    if (c === "," && !d && !q) { out.push(cur.trim()); cur = ""; } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
const parseArg = (a) => { const m = /^(\w+)\s*(?::\s*([\w.\[\], ]+?))?\s*(?::?=\s*([\s\S]+))?$/.exec(a); return m ? { name: m[1], type: m[2]?.trim() ?? null, default: m[3]?.trim() } : { name: a, type: null }; };

/** A light reading of one GDScript file: enough to find classes, methods, variables and calls. */
export function parseScript(path, text) {
  const clean = text.split("\n").map((l) => l.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|#.*$/g, (m, s) => s ?? "")).join("\n");
  const top = { path, extends: /^extends\s+("?[\w./:]+"?)/m.exec(clean)?.[1]?.replace(/"/g, "") ?? "RefCounted", class_name: /^class_name\s+(\w+)/m.exec(clean)?.[1] ?? null, funcs: {}, vars: {}, consts: {}, text: clean };
  let cur = null;
  const lines = clean.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m = /^(?:static\s+)?func\s+(\w+)\s*\(/.exec(l);
    if (m) {
      let sig = l, j = i;
      const open = (t) => [...t.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "")].reduce((n, c) => n + (c === "(" ? 1 : c === ")" ? -1 : 0), 0);
      while (open(sig) > 0 && j + 1 < lines.length) sig += "\n" + lines[++j];
      const a = sig.indexOf("("), b = sig.lastIndexOf(")");
      cur = top.funcs[m[1]] = { name: m[1], args: splitArgs(sig.slice(a + 1, b)).map(parseArg), line: i + 1, body: "", static: /^static/.test(l) };
      i = j;
      continue;
    }
    if (/^\S/.test(l)) {
      cur = null;
      m = /^(?:@\w+(?:\([^)]*\))?\s+)*(static\s+)?var\s+(\w+)\s*(?::\s*([\w.\[\], ]+?))?\s*(?::?=\s*(.+?))?\s*:?\s*$/.exec(l);
      if (m) top.vars[m[2]] = { type: m[3] ?? null, value: m[4] ?? null, static: Boolean(m[1]), line: i + 1 };
      m = /^const\s+(\w+)[^=]*=\s*(.+)$/.exec(l);
      if (m) top.consts[m[1]] = m[2];
    } else if (cur) cur.body += l + "\n";
  }
  return top;
}

export function readProject(proj) {
  const scripts = [], scenes = [];
  const walk = (d, depth) => {
    if (depth > 10 || scripts.length > 4000) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (SKIP.test(e.name) && (depth === 0 || e.name.startsWith("."))) continue;
      const p = join(d, e.name), res = "res://" + relative(proj, p).split(sep).join("/");
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name.endsWith(".gd") && statSync(p).size < 1_000_000) scripts.push(parseScript(res, readFileSync(p, "utf8")));
      else if (e.name.endsWith(".tscn") && statSync(p).size < 5_000_000) scenes.push({ path: res, text: readFileSync(p, "utf8") });
    }
  };
  walk(proj, 0);
  const cfg = readFileSync(join(proj, "project.godot"), "utf8");
  const section = (n) => new RegExp(`^\\[${n}\\]\\s*$([\\s\\S]*?)(?=^\\[|$(?![\\s\\S]))`, "m").exec(cfg)?.[1] ?? "";
  const autoloads = Object.fromEntries([...section("autoload").matchAll(/^(\w+)="\*?([^"]+)"/gm)].map((m) => [m[1], m[2]]));
  return { scripts, scenes, autoloads, main_scene: /^run\/main_scene="([^"]+)"/m.exec(cfg)?.[1] ?? null, name: /^config\/name="([^"]+)"/m.exec(cfg)?.[1] ?? "game" };
}

/** Which script files does this one use? By preload/load path or by class_name. */
function uses(s, all) {
  const out = new Set();
  for (const o of all) if (o !== s && (s.text.includes(`"${o.path}"`) || s.text.includes(`"${o.path.split("/").pop()}"`) || (o.class_name && new RegExp(`\\b${o.class_name}\\b`).test(s.text)))) out.add(o.path);
  return out;
}

const base = (s, all) => { let b = s.extends, n = 0; while (n++ < 12) { const o = all.find((x) => x.class_name === b || x.path === b || (b.endsWith(".gd") && x.path.endsWith("/" + b.replace("res://", "")))); if (!o) return b; b = o.extends; } return b; };
const NODE_BASES = /^(Node|Node2D|Node3D|Control|CanvasLayer|CharacterBody|StaticBody|RigidBody|Area|TileMap|GridMap|Sprite|Window|Camera|CanvasItem|Panel|Container|Label|Timer|AnimatableBody|Marker|Path)/;

/** Ranked candidates for "the thing that advances the game". */
export function findCandidates(p) {
  const all = p.scripts, deps = new Map(all.map((s) => [s.path, uses(s, all)])), out = [];
  /** The scene and place of a node that carries this script somewhere inside (the main scene first). */
  const insideOf = (s) => {
    for (const x of [...p.scenes].sort((a, b) => (b.path === p.main_scene) - (a.path === p.main_scene))) {
      const id = /\bid="([^"]+)"/.exec(x.text.split("\n").find((l) => l.startsWith("[ext_resource") && l.includes(`path="${s.path}"`)) ?? "")?.[1];
      if (!id) continue;
      for (const b of x.text.split(/^(?=\[node )/m).slice(2)) {
        if (!b.split(/\n\[/)[0].includes(`script = ExtResource("${id}")`)) continue;
        const name = /\bname="([^"]+)"/.exec(b)[1], parent = /\bparent="([^"]*)"/.exec(b)?.[1] ?? ".";
        return { scene: x.path, node: parent === "." ? name : `${parent}/${name}` };
      }
    }
    return null;
  };
  const sceneOf = (s) => p.scenes.filter((x) => x.text.includes(`path="${s.path}"`) && new RegExp(`script\\s*=\\s*ExtResource\\("?${/id="([^"]+)"/.exec(x.text.split("\n").find((l) => l.includes(`path="${s.path}"`)) ?? "")?.[1] ?? "\\0"}"?\\)`).test((x.text.split(/^\[node /m)[1] ?? "").split(/^\[/m)[0])).map((x) => x.path);
  for (const s of all) {
    if (/(^|\/)(tests?|demo|examples?|tools?|editor)\//i.test(s.path.replace("res://", "")) || /(^|\/)test_|_test\.gd$/.test(s.path)) continue;
    const b = base(s, all), node = NODE_BASES.test(b);
    if (/^(EditorPlugin|EditorScript|SceneTree|MainLoop|Shader)/.test(b) || /^(Theme|StyleBox|Texture|Material|Mesh)/.test(b)) continue;
    const auto = Object.entries(p.autoloads).find(([, v]) => v === s.path)?.[0] ?? null;
    const scenes = node ? sceneOf(s) : [];
    for (const f of Object.values(s.funcs)) {
      const named = STEP.find(([n]) => n === f.name), frame = FRAME.includes(f.name);
      if ((!named && !frame) || f.static) continue;
      if (frame && !node) continue;
      const free = f.args.filter((a) => a.default === undefined);
      const delta = free.length === 1 && (/^(_?delta|dt|_?d)$/.test(free[0].name) || free[0].type === "float" && /time|delta|dt/.test(free[0].name));
      const why = [];
      let score = named ? named[1] : 3;
      why.push(`${f.name}() advances it`);
      if (free.length && !delta) { score -= 8; why.push(`${f.name}() needs ${free.map((a) => a.name).join(", ")}, so something else calls it`); }
      if (!node) { score += 3; why.push("pure logic, no nodes"); }
      if (/(^|\/)(sim|simulation|core|model|world|economy|game|logic)(\/|_|\.)/i.test(s.path)) { score += 3; why.push("in a simulation folder or file"); }
      const nums = Object.values(s.vars).filter((v) => /^(int|float|Packed|Array|Dictionary)/.test(v.type ?? "") || /^[-\d.\[{]/.test(v.value ?? "") || /^Packed/.test(v.value ?? "")).length;
      score += Math.min(5, nums / 2);
      if (nums >= 4) why.push(`holds ${nums} state variables`);
      // The whole contains its parts: a script that uses another candidate ranks above it.
      const parts = all.filter((o) => o !== s && deps.get(s.path).has(o.path) && Object.keys(o.funcs).some((n) => STEP.some(([k]) => k === n)));
      const owners = all.filter((o) => o !== s && deps.get(o.path).has(s.path) && !/(^|\/)(tests?|ui)\//i.test(o.path) && Object.keys(o.funcs).some((n) => STEP.some(([k, v]) => k === n && v >= 8)));
      if (parts.length) { score += 4; why.push(`runs ${parts.map((o) => o.path.split("/").pop()).slice(0, 3).join(", ")}`); }
      if (owners.length) { score -= 4; why.push(`is run by ${owners.map((o) => o.path.split("/").pop()).slice(0, 2).join(", ")}`); }
      if (/kie_sim|KieSim/.test(s.text) && frame) { score -= 5; why.push("already a KIE runner"); }
      if (frame && p.main_scene && scenes.includes(p.main_scene)) { score += 3; why.push("main scene"); }
      if (frame && nums < 2) score -= 3;
      if (/Control|Label|Panel|Container|Camera/.test(b)) score -= 6;
      out.push({ script: s.path, method: f.name, score: +score.toFixed(1), kind: frame ? "frames" : node ? "node" : "object", delta, args_missing: free.length > 0 && !delta, autoload: auto, scene: scenes.find((x) => x === p.main_scene) ?? scenes[0] ?? null, inside: node && !scenes.length && !auto ? insideOf(s) : null, extends: b, why });
    }
  }
  const best = new Map();
  for (const c of out.sort((x, y) => y.score - x.score)) if (!best.has(c.script)) best.set(c.script, c);
  return [...best.values()].slice(0, 12);
}

const LITERAL = /^(-?\d+(\.\d+)?|true|false|"[^"]*")$/;

/** All calls that match `re` (which ends with an opening bracket), with the function they are in. */
function callsOf(re, all) {
  const found = [];
  for (const o of all) for (const f of Object.values(o.funcs)) for (const m of f.body.matchAll(re)) {
    let d = 1, i = m.index + m[0].length;
    const from = i;
    while (i < f.body.length && d) { if (f.body[i] === "(") d++; if (f.body[i] === ")") d--; i++; }
    found.push({ in: o, func: f, args: splitArgs(f.body.slice(from, i - 1)) });
  }
  return found;
}

/** Which plain values can this expression have at that place? Follows names through defaults, loops and callers. */
function literals(expr, call, all, depth = 0) {
  if (expr === undefined) return [];
  if (LITERAL.test(expr)) return [expr];
  if (!/^\w+$/.test(expr) || depth > 3) return [];
  const out = [], { in: s, func: f } = call, esc = expr;
  const at = f.args.findIndex((a) => a.name === expr);
  if (at >= 0) {
    if (LITERAL.test(f.args[at].default ?? "")) out.push(f.args[at].default);
    for (const c of callsOf(new RegExp(`(?:\\b|\\.)${f.name}\\(`, "g"), all)) if (c.func !== f) out.push(...literals(c.args[at], c, all, depth + 1));
  }
  for (const m of f.body.matchAll(new RegExp(`\\bvar\\s+${esc}\\s*(?::\\s*\\w+)?\\s*:?=\\s*(.+)`, "g"))) if (LITERAL.test(m[1].trim())) out.push(m[1].trim());
  for (const m of f.body.matchAll(new RegExp(`\\bfor\\s+${esc}(?:\\s*:\\s*\\w+)?\\s+in\\s+\\[([^\\]]*)\\]`, "g"))) out.push(...splitArgs(m[1]).filter((x) => LITERAL.test(x)));
  for (const v of [s.vars[expr]?.value, s.consts[expr]]) if (LITERAL.test(v?.trim() ?? "")) out.push(v.trim());
  return [...new Set(out)];
}

/** How is the class created in this project? The values used there give good defaults. */
function creationExample(s, all) {
  const names = [...(s.class_name ? [s.class_name] : [])];
  for (const o of all) for (const [k, v] of Object.entries(o.consts)) if (v.includes(`"${s.path}"`) || v.includes(`"${s.path.split("/").pop()}"`)) names.push(k);
  return [...new Set(names)].flatMap((n) => callsOf(new RegExp(`\\b${n}\\.new\\(`, "g"), all)).map((c) => ({ values: c.args.map((a) => literals(a, c, all)) }));
}
const guessFor = (type, name) => (type === "float" ? "1.0" : type === "bool" ? "true" : type === "String" ? '""' : type === "int" || /count|size|num/.test(name) ? "10" : null);

/** Arguments for a call: the seed, a settings dictionary, and numbers that become parameters. */
export function mapArgs(args, examples, vars) {
  const params = {}, notes = [];
  const code = args.map((a, i) => {
    if (/seed/i.test(a.name)) return "seed_value";
    if (a.type === "RandomNumberGenerator" || /^_?rng$/.test(a.name)) return "_rng(seed_value)";
    if (a.type === "Dictionary" || /^(params|config|settings|options)$/.test(a.name)) return a.default !== undefined ? a.default : "{}";
    const short = a.name.replace(/^p_|^_|_value$/g, "");
    // A variable of the class with a similar name ("scenario" -> scenario_id := "island") also tells its value.
    const alike = Object.entries(vars).filter(([k, v]) => (k === short || k.startsWith(short + "_")) && LITERAL.test(v.value ?? "") && v.value.startsWith('"') === (a.type === "String")).map(([, v]) => v.value);
    const seen = [...new Set([...examples.flatMap((e) => e.values?.[i] ?? []), ...(a.default !== undefined && LITERAL.test(a.default) ? [a.default] : []), ...alike])].filter((x) => x !== '""' && (a.type === "String") === x.startsWith('"'));
    const lit = seen[0];
    const value = lit ?? guessFor(a.type, a.name);
    if (a.default !== undefined && !LITERAL.test(a.default)) return a.default;
    if (value === null) { notes.push(`"${a.name}"${a.type ? ` (${a.type})` : ""} is not known: fill it in`); return `null`; }
    if (!lit) notes.push(`"${a.name}" = ${value} is a guess`);
    const name = short || a.name;
    if (value.startsWith('"')) {
      if (value === '""') return value;
      const values = seen.map((x) => JSON.parse(x));
      params[name] = { type: "enum", values, value: values[0], constructor_only: true };
      return `str(params.get("${name}", ${value}))`;
    }
    const type = value === "true" || value === "false" ? "bool" : a.type === "int" || (!a.type && !value.includes(".")) ? "int" : "float";
    params[name] = { type, value: type === "bool" ? value === "true" : Number(value), constructor_only: !vars[name] };
    return `${type}(params.get("${name}", ${value}))`;
  });
  return { code, params, notes };
}

/** Everything needed to write the adapter for one candidate. */
export function planAdapter(p, c) {
  const s = p.scripts.find((x) => x.path === c.script);
  const ex = creationExample(s, p.scripts);
  const init = c.kind === "object" || (c.kind === "node" && !c.scene && !c.autoload && !c.inside) ? s.funcs._init : null;
  const ctor = mapArgs(init?.args ?? [], ex, s.vars);
  const setup = Object.values(s.funcs).filter((f) => SETUP.includes(f.name) && !f.static && (c.autoload || c.kind !== "frames")).sort((a, b) => SETUP.indexOf(a.name) - SETUP.indexOf(b.name))[0] ?? null;
  // Only a setup method that takes the seed or nothing is called: others may need the real game.
  const how = setup ? callsOf(new RegExp(`\\.${setup.name}\\(`, "g"), p.scripts).filter((x) => x.args.length <= setup.args.length).map((x) => ({ values: x.args.map((a) => literals(a, x, p.scripts)) })) : [];
  const mapped = setup && !new RegExp(`\\b${setup.name}\\(`).test((s.funcs._init?.body ?? "") + (s.funcs._ready?.body ?? "")) ? mapArgs(setup.args, how, s.vars) : null;
  const wired = new RegExp(`connect\\(\\s*${setup?.name}\\b`).test(s.text); // a signal of the game calls it already
  const prep = mapped && !wired && !mapped.code.includes("null") ? { name: setup.name, ...mapped } : null;
  return { candidate: c, decision: findDecision(s, p.scripts), ctor, setup: prep, params: { ...ctor.params, ...(prep?.params ?? {}) }, notes: [...ctor.notes, ...(prep?.notes ?? [])], assigned: assignedOutsideInit(s), ...writtenBy(s, p.scripts) };
}

/** Who else changes the world? `fields`: last names ("p.alive = false" -> alive); `state`: variables of the
 * simulation that helper classes change ("sim.tension = 3" -> tension). Helpers of helpers count too. */
function writtenBy(s, all) {
  const seen = new Set([s.path]), todo = [s.path], fields = new Set(), state = new Set();
  while (todo.length && seen.size < 200) {
    const path = todo.pop(), x = all.find((o) => o.path === path);
    for (const n of assignedOutsideInit(x)) {
      const parts = n.split(".");
      fields.add(parts.at(-1));
      if (x !== s && parts.length > 1 && s.vars[parts[1]]) { state.add(parts[1]); state.add(parts.slice(1).join(".")); }
    }
    for (const d of uses(x, all)) if (!seen.has(d) && !/(^|\/)(tests?|ui|view|tools?)\//i.test(d)) { seen.add(d); todo.push(d); }
  }
  return { part_fields: fields, state };
}

/** A game that stops until the player decides: the variable that holds the question, the method that takes the answer. */
export function findDecision(s, all = []) {
  const method = Object.values(s.funcs).find((f) => /^(apply|make|resolve|answer|submit|pick|select|take|choose|handle)_?(choice|option|decision|answer|event)?$/.test(f.name) && /choice|option|decision|answer|event|choose|pick/.test(f.name) && f.args.filter((a) => a.default === undefined).length === 1 && (f.args[0].type === "int" || /idx|index|choice|option/.test(f.args[0].name)));
  if (!method) return null;
  const held = Object.keys(s.vars).filter((v) => /pending|waiting|awaiting|(current|active|open)_(event|decision|choice|dilemma)/.test(v));
  const name = held.find((v) => method.body.includes(v)) ?? held[0];
  if (!name) return null;
  let limits = null;
  for (const o of all) for (const f of Object.values(o.funcs)) if (/^(get_)?(available|valid|allowed|possible|legal)_(choices|options|decisions|answers)$/.test(f.name)) limits ??= { where: `${o.path.replace("res://", "")}:${f.line}`, name: f.name, call: f.static && o.class_name && f.args.length <= 2 && /^_?(event|inst|instance|decision|question|choice|pending|e)$/.test(f.args.at(-1)?.name ?? "") ? `${o.class_name}.${f.name}(${f.args.length === 2 ? "sim, " : ""}sim.${name})` : null };
  return { method: method.name, pending: name, limits };
}

/** Variables the game itself changes after the start: results, not settings. */
export function assignedOutsideInit(s) {
  const out = new Set();
  for (const f of Object.values(s.funcs)) {
    if (["_init", "_ready", "_enter_tree", ...SETUP].includes(f.name)) continue;
    for (const m of f.body.matchAll(/(?:^|[\s(;:])(?:self\.)?([A-Za-z_]\w*(?:\[["'][\w]+["']\]|\.\w+)*)\s*(?:[-+*/%|&]|<<|>>)?=(?!=)/gm)) out.add(m[1].replace(/\[["'](\w+)["']\]/g, ".$1"));
  }
  return out;
}

const HAZARDS = [
  [/\bTime\.get_(ticks|unix|datetime|time|date)/, "reads the clock", "use the tick number instead", "error"],
  [/\bOS\.(get_ticks|get_unix)/, "reads the clock", "use the tick number instead", "error"],
  [/\brandomize\(\)/, "randomize() picks a new seed on every start", "seed the generator from start(seed_value)", "error"],
  [/\bawait\b|\bcreate_timer\(/, "waits with await or a SceneTree timer", "count ticks instead: a waiting function cannot be saved", "warning"],
  [/\bcreate_tween\(/, "runs a Tween", "a Tween cannot be saved; keep tweens for looks only", "warning"],
  [/\bThread\.new\(|WorkerThreadPool/, "uses threads", "the order of threads can change results", "warning"],
];

/** Code in and below the simulation that can make two equal runs differ, with file and line. */
export function findHazards(p, start) {
  const todo = [start], seen = new Set(), out = [];
  while (todo.length && seen.size < 300) {
    const path = todo.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    const s = p.scripts.find((x) => x.path === path);
    if (!s) continue;
    for (const d of uses(s, p.scripts)) todo.push(d);
    s.text.split("\n").forEach((l, i) => { for (const [re, what, fix, severity] of HAZARDS) if (re.test(l)) out.push({ severity, where: `${path.replace("res://", "")}:${i + 1}`, what, fix }); });
  }
  return { files: seen.size, hazards: out.slice(0, 60) };
}
