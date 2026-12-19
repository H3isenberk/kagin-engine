// Spectre: static checks of Godot text scenes (.tscn). Read-only, no engine needed.
// Every finding is something the file itself shows (confidence "static"); what only a running
// scene can tell (nodes added by scripts, shapes assigned in code) is reported as a note, not an error.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const SKIP_DIRS = new Set([".git", ".godot", "node_modules", "build", ".kie", ".claude"]);
const BODY = /^(StaticBody|RigidBody|CharacterBody|AnimatableBody|Area)[23]D$/;
const SHAPE_OWNER = /^Collision(Shape|Polygon)[23]D$/;
const FAR = 100000;

function findScenes(dir, out = [], depth = 0) {
  if (depth > 12) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) findScenes(join(dir, e.name), out, depth + 1);
    } else if (e.name.endsWith(".tscn")) out.push(join(dir, e.name));
  }
  return out;
}

/** The Godot project folder (res://) a file belongs to: nearest ancestor with project.godot. */
function projectRoot(file, stop) {
  let d = dirname(file);
  for (;;) {
    if (existsSync(join(d, "project.godot"))) return d;
    const up = dirname(d);
    if (up === d || d === stop) return null;
    d = up;
  }
}

const attr = (header, name) => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(header);
  return m ? m[1] : null;
};

export function parseScene(text) {
  const ext = new Map();
  const sub = new Set();
  const nodes = [];
  let cur = null;
  let line = 0;
  for (const raw of text.split("\n")) {
    line++;
    const l = raw.trim();
    if (l.startsWith("[") && l.endsWith("]")) {
      cur = null;
      if (l.startsWith("[ext_resource")) ext.set(attr(l, "id"), { type: attr(l, "type"), path: attr(l, "path"), line });
      else if (l.startsWith("[sub_resource")) sub.add(attr(l, "id"));
      else if (l.startsWith("[node")) {
        const parent = attr(l, "parent");
        const name = attr(l, "name");
        const inst = /instance=ExtResource\("([^"]+)"\)/.exec(l);
        cur = { name, type: attr(l, "type"), parent, path: parent === null ? "." : parent === "." ? name : `${parent}/${name}`, instance: inst ? inst[1] : null, props: new Map(), line };
        nodes.push(cur);
      }
    } else if (cur && l.includes("=")) {
      const i = l.indexOf("=");
      cur.props.set(l.slice(0, i).trim(), l.slice(i + 1).trim());
    }
  }
  return { ext, sub, nodes };
}

const numbers = (v) => (/\(([^)]*)\)/.exec(v)?.[1] ?? "").split(",").map((x) => Number(x.trim().replace(/^inf$/, "Infinity").replace(/^-inf$/, "-Infinity").replace(/^nan$/, "NaN")));

function transformFindings(node) {
  const out = [];
  for (const [key, value] of node.props) {
    const is3 = value.startsWith("Transform3D(");
    const is2 = value.startsWith("Transform2D(");
    const isVec = /^(scale|position)$/.test(key) && /^Vector[23]\(/.test(value);
    if (!is3 && !is2 && !isVec) continue;
    const n = numbers(value);
    if (n.some((x) => !Number.isFinite(x))) {
      out.push(["error", "non-finite-transform", `${key} holds NaN or infinity`]);
      continue;
    }
    let origin = [];
    let axes = [];
    if (is3 && n.length === 12) {
      axes = [[n[0], n[3], n[6]], [n[1], n[4], n[7]], [n[2], n[5], n[8]]];
      origin = n.slice(9);
    } else if (is2 && n.length === 6) {
      axes = [n.slice(0, 2), n.slice(2, 4)];
      origin = n.slice(4);
    } else if (key === "scale") axes = n.map((x) => [x]);
    else if (key === "position") origin = n;
    if (axes.some((a) => Math.hypot(...a) < 1e-9)) out.push(["warning", "zero-scale", `${key} has a zero-length axis: the node is invisible and its inverse transform is undefined`]);
    if (origin.some((x) => Math.abs(x) > FAR)) out.push(["warning", "far-from-origin", `${key} places the node more than ${FAR} units from the origin (float precision loss)`]);
  }
  return out;
}

export function checkScene(file, { root = null } = {}) {
  const text = readFileSync(file, "utf8");
  const { ext, sub, nodes } = parseScene(text);
  const findings = [];
  const add = (severity, check, message, node = null) => findings.push({ severity, check, node, message, confidence: "static" });
  const res = root ?? projectRoot(file, null);

  for (const [id, e] of ext) {
    if (e.path?.startsWith("res://")) {
      if (res && !existsSync(join(res, e.path.slice(6)))) add("error", "missing-resource", `${e.type ?? "resource"} ${e.path} does not exist`);
    }
    if (id && !text.includes(`ExtResource("${id}")`)) add("note", "unused-resource", `${e.path} is loaded but never used in this scene`);
  }
  for (const m of text.matchAll(/SubResource\("([^"]+)"\)/g)) {
    if (!sub.has(m[1])) add("error", "missing-sub-resource", `SubResource("${m[1]}") is used but not defined`);
  }

  const byPath = new Map();
  const inherited = Boolean(nodes[0]?.instance);
  for (const n of nodes) {
    if (byPath.has(n.path)) add("error", "duplicate-node", `two nodes share the path ${n.path}`, n.path);
    byPath.set(n.path, n);
  }
  const underInstance = (path) => {
    const parts = path.split("/");
    for (let i = parts.length; i > 0; i--) if (byPath.get(parts.slice(0, i).join("/"))?.instance) return true;
    return false;
  };
  const children = new Map();
  for (const n of nodes) {
    if (n.parent === null) continue;
    if (n.parent !== "." && !byPath.has(n.parent) && !inherited && !underInstance(n.parent)) add("error", "missing-parent", `parent ${n.parent} is not in the scene`, n.path);
    const list = children.get(n.parent) ?? [];
    list.push(n);
    children.set(n.parent, list);
  }
  for (const n of nodes) {
    for (const [severity, check, message] of transformFindings(n)) add(severity, check, message, n.path);
    if (!n.type) continue;
    if (/^CollisionShape[23]D$/.test(n.type) && !n.props.has("shape")) add("warning", "shape-missing", `${n.type} has no shape in the scene file (fine only if a script assigns one)`, n.path);
    if (/^MeshInstance[23]D$/.test(n.type) && !n.props.has("mesh")) add("note", "mesh-missing", `${n.type} has no mesh in the scene file`, n.path);
    if (BODY.test(n.type)) {
      const kids = children.get(n.parent === null ? "." : n.path) ?? [];
      if (!kids.some((k) => SHAPE_OWNER.test(k.type ?? ""))) {
        const unknown = kids.some((k) => k.instance) || n.props.has("script");
        add(unknown ? "note" : "warning", "body-without-shape", `${n.type} has no collision shape child in the scene file${unknown ? " (an instanced child or its script may add one)" : ""}`, n.path);
      }
    }
  }
  const depth = Math.max(0, ...nodes.map((n) => (n.path === "." ? 0 : n.path.split("/").length)));
  if (depth > 12) add("note", "deep-tree", `node tree is ${depth} levels deep`);
  return { nodes: nodes.length, depth, findings };
}

/** Check one scene (path relative to the workspace, or res://...) or every .tscn below the workspace. */
export function spectre(workspace, { scene = null } = {}) {
  const ws = resolve(workspace);
  let files;
  if (scene) {
    let p = scene.startsWith("res://") ? scene.slice(6) : scene;
    let abs = resolve(ws, p);
    if (!existsSync(abs)) {
      // res:// paths belong to a Godot project that may sit in a subfolder of the workspace.
      const hit = findScenes(ws).find((f) => f.endsWith(sep + p.split("/").join(sep)));
      if (hit) abs = hit;
    }
    if (abs !== ws && !abs.startsWith(ws + sep)) throw new Error("The scene must be inside the workspace.");
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`Scene not found: ${scene}`);
    files = [abs];
  } else files = findScenes(ws).sort();
  const result = { schema: "kie-spectre/1", workspace: ws, scenes: 0, nodes: 0, errors: 0, warnings: 0, notes: 0, findings: [], limits: "Static .tscn checks only: binary .scn scenes, nodes created by scripts and geometry inside meshes are not examined." };
  for (const f of files) {
    const rel = relative(ws, f).split(sep).join("/");
    const r = checkScene(f, { root: projectRoot(f, ws) });
    result.scenes++;
    result.nodes += r.nodes;
    for (const x of r.findings) {
      result.findings.push({ scene: rel, ...x });
      result[x.severity === "error" ? "errors" : x.severity === "warning" ? "warnings" : "notes"]++;
    }
  }
  return result;
}

export function renderSpectre(r, { maxFindings = 60 } = {}) {
  const lines = [`Spectre: ${r.scenes} scene(s), ${r.nodes} node(s): ${r.errors} error(s), ${r.warnings} warning(s), ${r.notes} note(s).`];
  const order = { error: 0, warning: 1, note: 2 };
  const sorted = [...r.findings].sort((a, b) => order[a.severity] - order[b.severity]);
  for (const f of sorted.slice(0, maxFindings)) lines.push(`- [${f.severity}] ${f.scene}${f.node ? ` :: ${f.node}` : ""}: ${f.check}: ${f.message}`);
  if (sorted.length > maxFindings) lines.push(`... ${sorted.length - maxFindings} more (use --json for all).`);
  lines.push(r.limits);
  return lines.join("\n");
}
