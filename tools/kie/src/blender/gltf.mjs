// glTF 2.0 structural validator (no dependencies). Reads .glb or .gltf (+ external .bin/images),
// checks the JSON schema essentials, every index reference, buffer/accessor bounds, index data
// against vertex counts, POSITION min/max and NaN values, and collects scene statistics.
// It is not the Khronos reference validator; it checks what breaks or misleads a Godot import.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const COMPONENT = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const ELEMS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

export function parseContainer(path) {
  const buf = readFileSync(path);
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "glTF") {
    const version = buf.readUInt32LE(4);
    const length = buf.readUInt32LE(8);
    if (version !== 2) throw new Error(`GLB version ${version}, expected 2`);
    if (length !== buf.length) throw new Error(`GLB header length ${length} but file is ${buf.length} bytes`);
    let off = 12;
    let json = null;
    let bin = null;
    while (off + 8 <= buf.length) {
      const len = buf.readUInt32LE(off);
      const type = buf.readUInt32LE(off + 4);
      if (off + 8 + len > buf.length) throw new Error("GLB chunk runs past the end of the file");
      const data = buf.subarray(off + 8, off + 8 + len);
      if (type === 0x4e4f534a) json = JSON.parse(data.toString("utf8"));
      else if (type === 0x004e4942) bin = data;
      off += 8 + len;
    }
    if (!json) throw new Error("GLB has no JSON chunk");
    return { json, bin, glb: true };
  }
  return { json: JSON.parse(buf.toString("utf8")), bin: null, glb: false };
}

export function validateGltf(path) {
  const errors = [];
  const warnings = [];
  const err = (m) => errors.length < 200 && errors.push(m);
  const warn = (m) => warnings.length < 200 && warnings.push(m);
  let c;
  try {
    c = parseContainer(path);
  } catch (e) {
    return { valid: false, errors: [`unreadable: ${e.message}`], warnings, stats: null };
  }
  try {
    return checkDocument(path, c, errors, warnings, err, warn);
  } catch (e) {
    // Malformed in a way the checks above did not anticipate: report it, never crash the caller.
    err(`malformed glTF: ${e.message}`);
    return { valid: false, errors, warnings, stats: null };
  }
}

function checkDocument(path, c, errors, warnings, err, warn) {
  const g = c.json;
  if (!g || typeof g !== "object") throw new Error("JSON root is not an object");
  if (g?.asset?.version !== "2.0") err(`asset.version is ${g?.asset?.version}, expected "2.0"`);
  const arr = (k) => (Array.isArray(g[k]) ? g[k] : []);
  const ref = (where, kind, i) => {
    if (i === undefined) return true;
    if (!Number.isInteger(i) || i < 0 || i >= arr(kind).length) {
      err(`${where} references ${kind}[${i}] which does not exist`);
      return false;
    }
    return true;
  };
  // Buffers
  const buffers = arr("buffers").map((b, i) => {
    let data = null;
    if (b.uri === undefined) {
      if (!c.glb || i !== 0) err(`buffers[${i}] has no uri and is not the GLB binary chunk`);
      else data = c.bin;
    } else if (b.uri.startsWith("data:")) {
      data = Buffer.from(b.uri.split(",")[1] ?? "", "base64");
    } else {
      const p = join(dirname(path), decodeURIComponent(b.uri));
      if (b.uri.includes("..") || b.uri.startsWith("/")) err(`buffers[${i}].uri ${b.uri} leaves the asset folder`);
      if (!existsSync(p)) err(`buffers[${i}].uri ${b.uri} is missing`);
      else data = readFileSync(p);
    }
    if (data && data.length < b.byteLength) err(`buffers[${i}] declares ${b.byteLength} bytes but has ${data.length}`);
    return data;
  });
  arr("bufferViews").forEach((v, i) => {
    if (!ref(`bufferViews[${i}]`, "buffers", v.buffer)) return;
    const end = (v.byteOffset ?? 0) + v.byteLength;
    if (end > (g.buffers[v.buffer].byteLength ?? 0)) err(`bufferViews[${i}] ends at ${end}, past buffer ${v.buffer} (${g.buffers[v.buffer].byteLength} bytes)`);
  });
  const readAccessor = (ai) => {
    const a = g.accessors[ai];
    const v = g.bufferViews?.[a.bufferView];
    const data = v && buffers[v.buffer];
    if (!data) return null;
    const size = COMPONENT[a.componentType];
    const n = ELEMS[a.type];
    const stride = v.byteStride || size * n;
    const base = (v.byteOffset ?? 0) + (a.byteOffset ?? 0);
    const out = [];
    const rd = { 5120: "readInt8", 5121: "readUInt8", 5122: "readInt16LE", 5123: "readUInt16LE", 5125: "readUInt32LE", 5126: "readFloatLE" }[a.componentType];
    for (let k = 0; k < a.count; k++) for (let j = 0; j < n; j++) out.push(data[rd](base + k * stride + j * size));
    return out;
  };
  arr("accessors").forEach((a, i) => {
    if (!COMPONENT[a.componentType]) return err(`accessors[${i}] has invalid componentType ${a.componentType}`);
    if (!ELEMS[a.type]) return err(`accessors[${i}] has invalid type ${a.type}`);
    if (!Number.isInteger(a.count) || a.count < 1) err(`accessors[${i}].count ${a.count} must be >= 1`);
    if (a.bufferView === undefined) return; // all zeros (sparse not checked)
    if (!ref(`accessors[${i}]`, "bufferViews", a.bufferView)) return;
    const v = g.bufferViews[a.bufferView];
    const elem = COMPONENT[a.componentType] * ELEMS[a.type];
    const stride = v.byteStride || elem;
    const need = (a.byteOffset ?? 0) + stride * (a.count - 1) + elem;
    if (need > v.byteLength) err(`accessors[${i}] needs ${need} bytes but bufferViews[${a.bufferView}] has ${v.byteLength}`);
  });
  // Meshes only used by Godot collision-only / not-imported nodes are not drawn.
  const NOT_DRAWN = /-(conv)?colonly$|-noimp$/i;
  const meshUse = new Map();
  arr("nodes").forEach((n) => {
    if (n.mesh === undefined) return;
    const drawn = !NOT_DRAWN.test(n.name ?? "");
    meshUse.set(n.mesh, (meshUse.get(n.mesh) ?? false) || drawn);
  });
  const stats = { meshes: arr("meshes").length, primitives: 0, triangles: 0, vertices: 0, render_primitives: 0, render_triangles: 0, collision_only_triangles: 0, materials: arr("materials").length, textures: arr("textures").length, images: arr("images").length, nodes: arr("nodes").length, animations: arr("animations").length, node_names: [], extras_generated: [] };
  arr("meshes").forEach((m, mi) => {
    const drawn = meshUse.get(mi) ?? true;
    (m.primitives ?? []).forEach((p, pi) => {
      stats.primitives++;
      if (drawn) stats.render_primitives++;
      const trisBefore = stats.triangles;
      const where = `meshes[${mi}].primitives[${pi}]`;
      const pos = p.attributes?.POSITION;
      if (pos === undefined) return err(`${where} has no POSITION`);
      for (const [k, ai] of Object.entries(p.attributes ?? {})) ref(`${where}.${k}`, "accessors", ai);
      ref(`${where}.material`, "materials", p.material);
      if (!ref(`${where}.POSITION`, "accessors", pos)) return;
      const pa = g.accessors[pos];
      if (!pa.min || !pa.max) err(`${where} POSITION accessor has no min/max (required by glTF)`);
      const vcount = pa.count;
      stats.vertices += vcount;
      if (errors.length === 0) {
        const posv = readAccessor(pos);
        if (posv && posv.some((x) => !Number.isFinite(x))) err(`${where} POSITION contains NaN or infinite values`);
      }
      const mode = p.mode ?? 4;
      if (p.indices !== undefined && ref(`${where}.indices`, "accessors", p.indices)) {
        const ia = g.accessors[p.indices];
        if (![5121, 5123, 5125].includes(ia.componentType)) err(`${where} indices use component type ${ia.componentType}`);
        if (mode === 4) stats.triangles += Math.floor(ia.count / 3);
        if (errors.length === 0) {
          const idx = readAccessor(p.indices);
          const bad = idx?.findIndex((x) => x >= vcount);
          if (bad !== undefined && bad >= 0) err(`${where} index ${idx[bad]} at ${bad} is >= vertex count ${vcount}`);
        }
      } else if (mode === 4) stats.triangles += Math.floor(vcount / 3);
      if (drawn) stats.render_triangles += stats.triangles - trisBefore;
      else stats.collision_only_triangles += stats.triangles - trisBefore;
    });
  });
  arr("materials").forEach((m, i) => {
    for (const k of ["baseColorTexture", "metallicRoughnessTexture"]) if (m.pbrMetallicRoughness?.[k]) ref(`materials[${i}].${k}`, "textures", m.pbrMetallicRoughness[k].index);
    for (const k of ["normalTexture", "occlusionTexture", "emissiveTexture"]) if (m[k]) ref(`materials[${i}].${k}`, "textures", m[k].index);
  });
  arr("textures").forEach((t, i) => ref(`textures[${i}].source`, "images", t.source));
  arr("images").forEach((im, i) => {
    if (im.uri && !im.uri.startsWith("data:")) {
      if (im.uri.includes("..") || im.uri.startsWith("/")) err(`images[${i}].uri ${im.uri} leaves the asset folder`);
      else if (!existsSync(join(dirname(path), decodeURIComponent(im.uri)))) err(`images[${i}].uri ${im.uri} is missing`);
    } else if (im.bufferView !== undefined) ref(`images[${i}]`, "bufferViews", im.bufferView);
  });
  // Node hierarchy: valid references, no cycles, no node with two parents.
  const parent = new Map();
  arr("nodes").forEach((n, i) => {
    stats.node_names.push(n.name ?? `node${i}`);
    if (n.extras?.kie_generated) stats.extras_generated.push({ node: n.name, kind: n.extras.kie_generated });
    ref(`nodes[${i}].mesh`, "meshes", n.mesh);
    for (const ch of n.children ?? []) {
      if (!ref(`nodes[${i}].children`, "nodes", ch)) continue;
      if (parent.has(ch)) err(`nodes[${ch}] has two parents`);
      parent.set(ch, i);
    }
  });
  for (const start of parent.keys()) {
    const seen = new Set();
    let k = start;
    while (parent.has(k)) {
      if (seen.has(k)) {
        err(`node hierarchy has a cycle at nodes[${k}]`);
        break;
      }
      seen.add(k);
      k = parent.get(k);
    }
  }
  arr("scenes").forEach((s, i) => (s.nodes ?? []).forEach((n) => ref(`scenes[${i}].nodes`, "nodes", n)));
  if (g.scene !== undefined) ref("scene", "scenes", g.scene);
  if (!arr("scenes").length) warn("no scenes: Godot imports nothing visible");
  for (const ext of g.extensionsRequired ?? []) warn(`requires extension ${ext}: check Godot supports it`);
  return { valid: errors.length === 0, errors, warnings, stats, generator: g.asset?.generator ?? null };
}
