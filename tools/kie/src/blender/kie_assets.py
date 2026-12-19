# KIE asset engineering ops. Runs INSIDE a separate Blender process, loaded by kie_blender.py.
# Uses only Blender's public Python API (bpy, bmesh, mathutils). Never saves the source .blend:
# every generated object (LOD, collision) lives in memory for the export and is discarded.
import hashlib
import math
import os
import shutil
import tempfile
import time

import bmesh
import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.kdtree import KDTree

EPS_AREA = 1e-10
EPS_LEN = 1e-6


def _r(v, n=5):
    return round(float(v), n)


def _mesh_objects(names=None):
    objs = [o for o in bpy.context.scene.objects if o.type == "MESH" and o.data]
    if names:
        missing = [n for n in names if n not in bpy.data.objects]
        if missing:
            raise ValueError(f"Objects not found: {', '.join(missing)}")
        objs = [o for o in objs if o.name in names]
    return objs


def _world_bounds(obj):
    pts = [obj.matrix_world @ Vector(c) for c in obj.bound_box]
    mn = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    mx = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    return mn, mx


def _bm_from(obj, evaluated=False, world=False):
    bm = bmesh.new()
    if evaluated:
        dg = bpy.context.evaluated_depsgraph_get()
        ev = obj.evaluated_get(dg)
        me = ev.to_mesh()
        bm.from_mesh(me)
        ev.to_mesh_clear()
    else:
        bm.from_mesh(obj.data)
    if world:
        bm.transform(obj.matrix_world)
    return bm


# ---------------------------------------------------------------------------------------------
# 3.2 Geometry intelligence


def analyze_object(obj, max_detail=20, dup_dist=1e-5):
    bm = _bm_from(obj)
    bm.verts.ensure_lookup_table()
    bm.faces.ensure_lookup_table()
    findings = {}

    def note(code, count, sample=None):
        if count:
            findings[code] = {"count": count, **({"sample": sample[:max_detail]} if sample else {})}

    boundary = [e.index for e in bm.edges if e.is_boundary]
    nonmanifold = [e.index for e in bm.edges if len(e.link_faces) > 2]
    wire = [e.index for e in bm.edges if e.is_wire]
    loose = [v.index for v in bm.verts if not v.link_edges]
    zero_edges = [e.index for e in bm.edges if e.calc_length() < EPS_LEN]
    degenerate = [f.index for f in bm.faces if f.calc_area() < EPS_AREA]
    bad_normals = [f.index for f in bm.faces if any(math.isnan(c) for c in f.normal) or (f.normal.length < 0.5 and f.calc_area() >= EPS_AREA)]
    # Winding consistency: on a manifold edge the two faces must traverse it in opposite directions.
    inconsistent = []
    for e in bm.edges:
        if len(e.link_loops) == 2 and e.link_loops[0].vert == e.link_loops[1].vert:
            inconsistent.append(e.index)
    # Duplicate vertices within dup_dist.
    kd = KDTree(len(bm.verts))
    for v in bm.verts:
        kd.insert(v.co, v.index)
    kd.balance()
    dup_pairs = 0
    dup_sample = []
    for v in bm.verts:
        for (_co, idx, _d) in kd.find_range(v.co, dup_dist):
            if idx > v.index:
                dup_pairs += 1
                if len(dup_sample) < max_detail:
                    dup_sample.append([v.index, idx])
    # Coplanar neighbours: edges whose two faces are flat to each other (limited dissolve candidates).
    coplanar = sum(1 for e in bm.edges if len(e.link_faces) == 2 and e.calc_face_angle(1.0) < math.radians(0.5))
    closed = not boundary and not nonmanifold and not wire
    signed_volume = bm.calc_volume(signed=True) if closed and bm.faces else None
    note("boundary_edges", len(boundary), boundary)
    note("non_manifold_edges", len(nonmanifold), nonmanifold)
    note("wire_edges", len(wire), wire)
    note("loose_vertices", len(loose), loose)
    note("zero_length_edges", len(zero_edges), zero_edges)
    note("degenerate_faces", len(degenerate), degenerate)
    note("invalid_normals", len(bad_normals), bad_normals)
    note("inconsistent_winding", len(inconsistent), inconsistent)
    note("duplicate_vertices", dup_pairs, dup_sample)
    if signed_volume is not None and signed_volume < 0:
        note("inverted_normals", 1)

    # UVs
    uv = {"layers": [l.name for l in obj.data.uv_layers]}
    layer = bm.loops.layers.uv.active
    if layer is not None:
        nan = 0
        outside = 0
        zero_area = 0
        for f in bm.faces:
            pts = [l[layer].uv for l in f.loops]
            if any(math.isnan(p.x) or math.isnan(p.y) for p in pts):
                nan += 1
                continue
            if any(p.x < -1e-4 or p.x > 1.0001 or p.y < -1e-4 or p.y > 1.0001 for p in pts):
                outside += 1
            area = 0.0
            for i in range(len(pts)):
                a, b = pts[i], pts[(i + 1) % len(pts)]
                area += a.x * b.y - b.x * a.y
            if abs(area) < 1e-12:
                zero_area += 1
        uv.update({"nan_faces": nan, "faces_outside_0_1": outside, "zero_area_faces": zero_area})
        note("uv_nan", nan)
        note("uv_zero_area", zero_area)
    tris = sum(len(f.verts) - 2 for f in bm.faces)
    mn, mx = _world_bounds(obj)
    size = mx - mn
    surface = 2 * (size.x * size.y + size.y * size.z + size.x * size.z)
    sx, sy, sz = obj.scale
    slots = obj.material_slots
    result = {
        "name": obj.name,
        "verts": len(bm.verts),
        "faces": len(bm.faces),
        "tris": tris,
        "closed": closed,
        "signed_volume": _r(signed_volume) if signed_volume is not None else None,
        "bounds": {"min": [_r(c) for c in mn], "max": [_r(c) for c in mx], "size": [_r(c) for c in size]},
        "tri_density_per_m2": _r(tris / surface, 2) if surface > 1e-9 else None,
        "coplanar_edges": coplanar,
        "scale": {"value": [_r(c) for c in obj.scale], "uniform": abs(sx - sy) < 1e-4 and abs(sy - sz) < 1e-4, "applied": all(abs(c - 1) < 1e-4 for c in obj.scale), "negative": min(sx, sy, sz) < 0},
        "material_slots": len(slots),
        "empty_material_slots": sum(1 for s in slots if s.material is None),
        "uv": uv,
        "findings": findings,
    }
    bm.free()
    return result


def transform_report(obj, far=10000.0):
    """Transforms glTF (translation, rotation, scale per node) cannot carry, or that lose precision."""
    problems = {}
    mw = obj.matrix_world
    flat = [mw[i][j] for i in range(4) for j in range(4)]
    if any(math.isnan(x) or math.isinf(x) for x in flat):
        problems["invalid_transform"] = ("error", "world matrix contains NaN or infinite values")
        return {"name": obj.name, "problems": problems}
    loc, rot, scale = mw.decompose()
    if min(abs(c) for c in scale) < 1e-8:
        problems["zero_scale"] = ("error", "scale is zero on at least one axis: the object collapses and normals are undefined")
    else:
        # Shear: a rotated child under a non-uniformly scaled parent. Rebuild the matrix from
        # translation, rotation and scale; what is left over cannot be exported.
        from mathutils import Matrix

        rebuilt = Matrix.LocRotScale(loc, rot, scale)
        err = max(abs(rebuilt[i][j] - mw[i][j]) for i in range(3) for j in range(3))
        size = max(max(abs(c) for c in scale), 1e-9)
        if err / size > 1e-4:
            problems["sheared_transform"] = ("error", f"world transform has shear (non-uniform parent scale with a rotated child; residual {err:.4g}): glTF nodes cannot represent it and Godot will show a different shape. Apply the parent's scale.")
    if loc.length > far:
        problems["far_from_origin"] = ("warning", f"object is {loc.length:.0f} m from the origin: 32-bit float precision gives visible jitter")
    if obj.type == "MESH" and obj.data and len(obj.data.vertices):
        mn, mx = _world_bounds(obj)
        centre = (mn + mx) / 2
        diag = (mx - mn).length
        if diag > 1e-9 and (centre - loc).length > 25 * diag:
            problems["origin_far_from_geometry"] = ("warning", "object origin is far from its geometry: rotation and LOD distance in Godot use the origin")
    if obj.parent and obj.parent.type == "ARMATURE" and any(abs(c - 1) > 1e-4 for c in obj.parent.scale):
        problems["scaled_armature"] = ("warning", "armature is scaled: apply scale before exporting animations")
    return {"name": obj.name, "problems": problems}


def _intersections(objs, max_objects=60):
    """Pairs of mesh objects whose surfaces intersect (world space BVH overlap). Bounded."""
    objs = objs[:max_objects]
    trees = {}
    for o in objs:
        bm = _bm_from(o, evaluated=True, world=True)
        trees[o.name] = (BVHTree.FromBMesh(bm), _world_bounds(o))
        bm.free()
    pairs = []
    names = list(trees)
    for i, a in enumerate(names):
        for b in names[i + 1:]:
            (ta, (amn, amx)), (tb, (bmn, bmx)) = trees[a], trees[b]
            if any(amx[k] < bmn[k] or bmx[k] < amn[k] for k in range(3)):
                continue
            hits = ta.overlap(tb)
            if hits:
                pairs.append({"a": a, "b": b, "face_pairs": len(hits)})
    return {"checked_objects": len(names), "truncated": max(0, len(objs) - max_objects), "pairs": pairs}


def op_analyze(args):
    objs = _mesh_objects(args.get("objects"))
    started = time.time()
    per = [analyze_object(o, int(args.get("max_detail", 20))) for o in objs]
    inter = _intersections(objs, int(args.get("max_intersection_objects", 60))) if args.get("intersections", True) else None
    issues = []

    def add(sev, code, msg, obj=None, count=None):
        issues.append({"severity": sev, "code": code, "object": obj, "count": count, "message": msg})

    sev = {
        "non_manifold_edges": ("error", "edges shared by more than two faces; physics and boolean tools fail"),
        "inverted_normals": ("error", "closed mesh has negative volume: normals point inward"),
        "inconsistent_winding": ("error", "neighbouring faces have opposite winding: shading seams and backface culling holes"),
        "invalid_normals": ("error", "faces with NaN or zero normals"),
        "degenerate_faces": ("warning", "zero-area faces: wasted triangles, bad tangents"),
        "zero_length_edges": ("warning", "zero-length edges"),
        "duplicate_vertices": ("warning", "vertices on top of each other (merge by distance)"),
        "loose_vertices": ("info", "vertices without edges"),
        "wire_edges": ("info", "edges without faces (not exported as geometry)"),
        "uv_nan": ("error", "UV coordinates are NaN"),
        "uv_zero_area": ("warning", "faces with zero UV area (texture stretched to a line)"),
        "boundary_edges": ("info", "open mesh (boundary edges): fine for props, not for trimesh collision or volume"),
    }
    for o in per:
        for code, f in o["findings"].items():
            s, m = sev.get(code, ("info", code))
            add(s, code, m, o["name"], f["count"])
        if o["scale"]["negative"]:
            add("error", "negative_scale", "negative scale flips normals", o["name"])
        elif not o["scale"]["applied"]:
            add("warning", "unapplied_scale" if o["scale"]["uniform"] else "non_uniform_scale", "scale not applied" + ("" if o["scale"]["uniform"] else " and non-uniform: collision and normals distort"), o["name"])
        if o["material_slots"] > int(args.get("max_material_slots", 4)):
            add("warning", "many_material_slots", f"{o['material_slots']} material slots: one draw call each", o["name"])
        if o["empty_material_slots"]:
            add("warning", "empty_material_slot", "empty material slot", o["name"], o["empty_material_slots"])
        if not o["uv"]["layers"] and o["faces"]:
            add("warning", "no_uv", "no UV map", o["name"])
        if o["coplanar_edges"] > max(8, 0.2 * o["faces"]):
            add("info", "dissolvable_edges", f"{o['coplanar_edges']} edges between coplanar faces: Limited Dissolve could remove them", o["name"], o["coplanar_edges"])
        d = o["tri_density_per_m2"]
        if d is not None and args.get("max_tri_density") and d > float(args["max_tri_density"]):
            add("warning", "dense_mesh", f"{d} triangles per m² of bounding surface, limit {args['max_tri_density']}", o["name"])
    if inter:
        for p in inter["pairs"]:
            add("info", "intersecting_objects", f"surfaces of {p['a']} and {p['b']} intersect ({p['face_pairs']} face pairs)", p["a"])
    transforms = [transform_report(o) for o in bpy.context.scene.objects if not args.get("objects") or o.name in args["objects"]]
    for tr in transforms:
        for code, (sev_, msg) in tr["problems"].items():
            add(sev_, code, msg, tr["name"])
    counts = {}
    for i in issues:
        counts[i["severity"]] = counts.get(i["severity"], 0) + 1
    return {"ok": counts.get("error", 0) == 0, "counts": counts, "issues": issues, "objects": per, "transforms": [t for t in transforms if t["problems"]], "intersections": inter, "ms": int((time.time() - started) * 1000)}


# ---------------------------------------------------------------------------------------------
# 3.5 Material translator (Blender node tree -> what glTF and Godot will actually get)

GLTF_INPUTS = {
    "Base Color": "baseColor",
    "Metallic": "metallic",
    "Roughness": "roughness",
    "Normal": "normal",
    "Emission Color": "emissive",
    "Emission Strength": "emissiveStrength",
    "Alpha": "alpha",
}
DATA_CHANNELS = {"metallic", "roughness", "normal", "occlusion"}  # should be Non-Color


def _trace(socket, depth=0):
    """Follow a linked input back to what drives it. Returns a description of the source."""
    if not socket.is_linked:
        v = socket.default_value
        try:
            v = [_r(x, 4) for x in v]
        except TypeError:
            v = _r(v, 4)
        return {"kind": "value", "value": v}
    link = socket.links[0]
    node = link.from_node
    t = node.bl_idname
    if t == "ShaderNodeTexImage":
        img = node.image
        return {"kind": "texture", "image": img.name if img else None, "output": link.from_socket.name}
    if t == "ShaderNodeNormalMap":
        inner = _trace(node.inputs["Color"], depth + 1)
        return {"kind": "normal_map", "strength": _r(node.inputs["Strength"].default_value), "space": node.space, "source": inner}
    if t in ("ShaderNodeSeparateColor", "ShaderNodeSeparateRGB") and depth < 4:
        inner = _trace(node.inputs[0], depth + 1)
        return {"kind": "channel", "channel": link.from_socket.name, "source": inner}
    if t in ("ShaderNodeMapping", "ShaderNodeUVMap", "ShaderNodeTexCoord"):
        return {"kind": "uv_transform", "node": t}
    return {"kind": "unsupported_node", "node": t, "label": node.label or node.name}


def _path_problems(img):
    """Why a texture path will not survive another machine or operating system."""
    raw = img.filepath or ""
    if not raw or img.packed_file is not None or img.source != "FILE":
        return []
    out = []
    win_abs = len(raw) > 2 and raw[1] == ":" and raw[0].isalpha()
    if win_abs or raw.startswith("/") and not raw.startswith("//") or raw.startswith("\\\\"):
        out.append("absolute path: breaks on any other machine (File > External Data > Make Paths Relative, or pack)")
    if "\\" in raw:
        out.append("backslashes in the path: not portable to macOS/Linux")
    if raw.startswith("//") and ".." in raw.replace("\\", "/").split("/"):
        out.append("relative path leaves the .blend's folder (..): it breaks when the asset folder moves; keep textures beside or below the .blend")
    abspath = bpy.path.abspath(raw)
    folder, name = os.path.split(abspath)
    if os.path.isdir(folder) and not os.path.exists(abspath):
        hit = [f for f in os.listdir(folder) if f.lower() == name.lower()]
        if hit:
            out.append(f"file name differs only by letter case from '{hit[0]}': works on macOS/Windows, missing on Linux")
    elif os.path.exists(abspath) and os.path.isdir(folder) and name not in os.listdir(folder):
        out.append("file name letter case does not match the file on disk: it will be missing on case-sensitive systems")
    try:
        name.encode("ascii")
    except UnicodeEncodeError:
        out.append("non-ASCII characters in the file name: risky across platforms and archive tools")
    return out


def _image_report(img):
    path = bpy.path.abspath(img.filepath) if img.filepath else ""
    w, h = img.size
    pot = lambda n: n > 0 and (n & (n - 1)) == 0  # noqa: E731
    return {
        "name": img.name,
        "size": [w, h],
        "power_of_two": pot(w) and pot(h),
        "colorspace": img.colorspace_settings.name,
        "packed": img.packed_file is not None,
        "exists": img.packed_file is not None or img.source == "GENERATED" or (bool(path) and os.path.exists(path)),
        "filepath": img.filepath,
        "path_problems": _path_problems(img),
        # RGBA8 with a full mip chain: w*h*4*4/3 bytes (estimate; GPU compression lowers it)
        "estimated_vram_bytes": int(w * h * 4 * 4 / 3),
    }


def material_report(mat):
    out = {"name": mat.name, "users": mat.users, "status": "supported", "channels": {}, "problems": [], "images": []}
    if not mat.use_nodes or not mat.node_tree:
        out["status"] = "partial"
        out["problems"].append("material does not use nodes: only the viewport color is exported")
        return out
    nodes = mat.node_tree.nodes
    outputs = [n for n in nodes if n.bl_idname == "ShaderNodeOutputMaterial" and n.is_active_output] or [n for n in nodes if n.bl_idname == "ShaderNodeOutputMaterial"]
    if not outputs or not outputs[0].inputs["Surface"].is_linked:
        out["status"] = "unsupported"
        out["problems"].append("no shader connected to the Material Output")
        return out
    shader = outputs[0].inputs["Surface"].links[0].from_node
    out["shader"] = shader.bl_idname
    if shader.bl_idname == "ShaderNodeEmission":
        out["channels"]["emissive"] = _trace(shader.inputs["Color"])
        out["status"] = "partial"
        out["problems"].append("Emission-only shader: exported as an emissive material without base color")
        return out
    if shader.bl_idname == "ShaderNodeBsdfDiffuse":
        out["channels"]["baseColor"] = _trace(shader.inputs["Color"])
        out["status"] = "partial"
        out["problems"].append("Diffuse BSDF: exported as base color only; use Principled BSDF")
        return out
    if shader.bl_idname != "ShaderNodeBsdfPrincipled":
        out["status"] = "unsupported"
        out["problems"].append(f"{shader.bl_idname} is not representable in glTF; bake it to textures or use Principled BSDF")
        return out
    for sock, key in GLTF_INPUTS.items():
        if sock in shader.inputs:
            out["channels"][key] = _trace(shader.inputs[sock])
    # Occlusion lives in the "glTF Material Output" / "glTF Settings" node group by convention.
    for n in nodes:
        if n.bl_idname == "ShaderNodeGroup" and n.node_tree and n.node_tree.name in ("glTF Material Output", "glTF Settings") and "Occlusion" in n.inputs:
            out["channels"]["occlusion"] = _trace(n.inputs["Occlusion"])
    # Principled features outside core glTF metallic-roughness: they export as extensions or not
    # at all, and Godot reads only some extensions. Named so nothing is lost silently.
    extended = []
    for sock, label in (("Transmission Weight", "transmission (glass)"), ("Transmission", "transmission (glass)"), ("Subsurface Weight", "subsurface scattering"), ("Subsurface", "subsurface scattering"), ("Coat Weight", "clearcoat"), ("Clearcoat", "clearcoat"), ("Sheen Weight", "sheen"), ("Sheen", "sheen"), ("Anisotropic", "anisotropy")):
        i = shader.inputs.get(sock)
        if i is not None and (i.is_linked or (isinstance(i.default_value, float) and i.default_value > 1e-6)) and label not in extended:
            extended.append(label)
    if extended:
        out["extended_features"] = extended
        out["problems"].append(f"uses {', '.join(extended)}: outside core glTF PBR; exported as extensions at best. Check the result in Godot or bake.")
    used_images = set()
    for key, src in out["channels"].items():
        stack = [src]
        while stack:
            s = stack.pop()
            if s.get("kind") == "unsupported_node":
                out["status"] = "partial"
                out["problems"].append(f"{key} is driven by {s['node']}: the glTF exporter cannot represent it (bake it to a texture)")
            if s.get("kind") == "texture" and s.get("image"):
                used_images.add((key, s["image"]))
            if "source" in s:
                stack.append(s["source"])
    nm = out["channels"].get("normal")
    if nm and nm.get("kind") == "texture":
        out["problems"].append("normal input linked to a texture without a Normal Map node: it will not be read as a normal map")
        out["status"] = "partial"
    imgs = {}
    for key, name in sorted(used_images):
        img = bpy.data.images.get(name)
        if not img:
            continue
        rep = imgs.setdefault(name, {**_image_report(img), "channels": []})
        rep["channels"].append(key)
        if key in DATA_CHANNELS and rep["colorspace"] not in ("Non-Color", "Raw", "Linear Rec.709", "Linear"):
            out["problems"].append(f"{name} feeds {key} but its color space is {rep['colorspace']}; set Non-Color")
        if key == "baseColor" and rep["colorspace"] in ("Non-Color", "Raw"):
            out["problems"].append(f"{name} feeds base color but is Non-Color; set sRGB")
        if not rep["exists"]:
            out["problems"].append(f"{name} file is missing: {rep['filepath']}")
        for pp in rep.get("path_problems", []):
            out["problems"].append(f"{name}: {pp}")
        if not rep["power_of_two"]:
            out["problems"].append(f"{name} is {rep['size'][0]}x{rep['size'][1]}, not a power of two (no mipmaps on some GPUs, wasted memory)")
    out["images"] = list(imgs.values())
    alpha = out["channels"].get("alpha", {})
    transparent = alpha.get("kind") != "value" or alpha.get("value", 1) < 1
    method = getattr(mat, "surface_render_method", None) or getattr(mat, "blend_method", None)
    out["transparency"] = {"uses_alpha": transparent, "render_method": method, "gltf_alpha_mode": ("BLEND" if method in ("BLENDED", "BLEND") else "MASK" if method == "CLIP" else "BLEND or MASK") if transparent else "OPAQUE"}
    if out["problems"] and out["status"] == "supported":
        out["status"] = "supported_with_warnings"
    return out


def op_materials(args):
    names = args.get("materials")
    mats = [m for m in bpy.data.materials if (not names or m.name in names) and (m.users or args.get("include_unused"))]
    reports = [material_report(m) for m in mats]
    vram = 0
    seen = set()
    for r in reports:
        for i in r["images"]:
            if i["name"] not in seen:
                seen.add(i["name"])
                vram += i["estimated_vram_bytes"]
    return {"materials": reports, "summary": {s: sum(1 for r in reports if r["status"] == s) for s in ("supported", "supported_with_warnings", "partial", "unsupported")}, "estimated_texture_vram_bytes": vram}


# ---------------------------------------------------------------------------------------------
# 3.3 LOD and 3.4 collision: built on in-memory copies, never on the source objects


def _baked_copy(obj, name, collection):
    dg = bpy.context.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(obj.evaluated_get(dg), preserve_all_data_layers=True, depsgraph=dg)
    me.name = name
    o = bpy.data.objects.new(name, me)
    o.matrix_world = obj.matrix_world.copy()
    collection.objects.link(o)
    return o


def _decimated(obj, ratio, name, collection):
    o = _baked_copy(obj, name, collection)
    if ratio < 1.0:
        mod = o.modifiers.new("KIE_Decimate", "DECIMATE")
        mod.decimate_type = "COLLAPSE"
        mod.ratio = max(0.001, float(ratio))
        dg = bpy.context.evaluated_depsgraph_get()
        me = bpy.data.meshes.new_from_object(o.evaluated_get(dg), preserve_all_data_layers=True, depsgraph=dg)
        o.modifiers.remove(mod)
        old = o.data
        o.data = me
        me.name = name
        bpy.data.meshes.remove(old)
    return o


def _tris(me):
    return sum(len(p.vertices) - 2 for p in me.polygons)


def _one_sided(points, tree, samples):
    if not points:
        return [0.0]
    step = max(1, len(points) // samples)
    out = []
    for co in points[::step]:
        hit = tree.find_nearest(co)
        out.append(hit[3] if hit and hit[0] is not None else float("inf"))
    return out


def _surface_error(src, lod, samples=2000):
    """Two-sided sampled surface distance (world space), relative to the bounds diagonal:
    source vertices to the LOD surface (detail that was lost) and LOD vertices to the source
    surface (geometry the simplification pushed outside the original shape)."""
    bm_l = _bm_from(lod, world=True)
    bm_s = _bm_from(src, evaluated=True, world=True)
    lost = _one_sided([v.co.copy() for v in bm_s.verts], BVHTree.FromBMesh(bm_l), samples)
    added = _one_sided([v.co.copy() for v in bm_l.verts], BVHTree.FromBMesh(bm_s), samples)
    bm_l.free()
    bm_s.free()
    mn, mx = _world_bounds(src)
    diag = (mx - mn).length or 1.0
    worst = max(max(lost), max(added))
    return {"max": _r(worst), "mean": _r((sum(lost) + sum(added)) / (len(lost) + len(added))), "relative_max": _r(worst / diag, 6), "source_to_lod_max": _r(max(lost)), "lod_to_source_max": _r(max(added)), "samples": len(lost) + len(added)}


def make_lods(objs, levels, collection):
    """levels: [{"ratio": 0.5} | {"max_tris": 800}, ...] -> per object list of LOD objects + metrics."""
    report = []
    created = []
    for obj in objs:
        base_tris = _tris(obj.evaluated_get(bpy.context.evaluated_depsgraph_get()).data)
        rows = [{"level": 0, "object": obj.name, "tris": base_tris, "ratio": 1.0}]
        for i, lv in enumerate(levels, start=1):
            ratio = float(lv["ratio"]) if "ratio" in lv else min(1.0, float(lv["max_tris"]) / max(1, base_tris))
            o = _decimated(obj, ratio, f"{obj.name}_LOD{i}", collection)
            o["kie_generated"] = f"lod{i}"
            t = _tris(o.data)
            err = _surface_error(obj, o)
            row = {"level": i, "object": o.name, "requested_ratio": _r(ratio, 4), "tris": t, "ratio": _r(t / max(1, base_tris), 4), "surface_error": err}
            if "max_tris" in lv and t > int(lv["max_tris"]) * 1.05:
                row["warning"] = f"decimation reached {t} tris, budget {lv['max_tris']}"
            if "max_relative_error" in lv and err["relative_max"] > float(lv["max_relative_error"]):
                row["warning"] = f"surface error {err['relative_max']} above {lv['max_relative_error']} of the bounds diagonal"
            rows.append(row)
            created.append(o)
        report.append({"object": obj.name, "levels": rows})
    return report, created


def make_collision(obj, mode, collection, max_hull_verts=64, target_tris=200):
    """Generated collision geometry, named with Godot import hints. Never touches `obj`."""
    if mode == "box":
        mn, mx = _world_bounds(obj)
        bm = bmesh.new()
        bmesh.ops.create_cube(bm, size=1.0)
        for v in bm.verts:
            v.co = Vector(((mn.x + mx.x) / 2 + v.co.x * (mx.x - mn.x), (mn.y + mx.y) / 2 + v.co.y * (mx.y - mn.y), (mn.z + mx.z) / 2 + v.co.z * (mx.z - mn.z)))
        suffix = "-convcolonly"
    elif mode == "convex":
        bm = _bm_from(obj, evaluated=True, world=True)
        res = bmesh.ops.convex_hull(bm, input=list(bm.verts))
        bmesh.ops.delete(bm, geom=list(set(res["geom_interior"]) | set(res["geom_unused"])), context="VERTS")
        if len(bm.verts) > max_hull_verts:
            # Keep the most spread-out hull points (farthest-point sampling, deterministic), then
            # re-hull them: still convex, still bounded by the original hull.
            pts = [v.co.copy() for v in bm.verts]
            centroid = sum(pts, Vector()) / len(pts)
            chosen = [max(range(len(pts)), key=lambda i: (pts[i] - centroid).length)]
            dist = [(p - pts[chosen[0]]).length for p in pts]
            while len(chosen) < max_hull_verts:
                i = max(range(len(pts)), key=lambda k: dist[k])
                chosen.append(i)
                dist = [min(dist[k], (pts[k] - pts[i]).length) for k in range(len(pts))]
            bm.free()
            bm = bmesh.new()
            for i in chosen:
                bm.verts.new(pts[i])
            res = bmesh.ops.convex_hull(bm, input=list(bm.verts))
            bmesh.ops.delete(bm, geom=list(set(res["geom_interior"]) | set(res["geom_unused"])), context="VERTS")
        suffix = "-convcolonly"
    elif mode == "mesh":
        base = _bm_from(obj, evaluated=True)
        n = sum(len(f.verts) - 2 for f in base.faces)
        base.free()
        o = _decimated(obj, min(1.0, target_tris / max(1, n)), "tmpcol", collection)
        bm = _bm_from(o, world=True)
        m = o.data
        bpy.data.objects.remove(o)
        bpy.data.meshes.remove(m)
        suffix = "-colonly"
    else:
        raise ValueError("collision mode must be box, convex or mesh")
    name = f"{obj.name}{suffix}"
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    col = bpy.data.objects.new(name, me)
    col["kie_generated"] = f"collision:{mode}"
    collection.objects.link(col)
    stats = {"object": obj.name, "collision_object": name, "mode": mode, "generated": True, "verts": len(me.vertices), "tris": _tris(me), "godot_shape": "ConvexPolygonShape3D" if suffix == "-convcolonly" else "ConcavePolygonShape3D"}
    if mode == "convex" and stats["verts"] > max_hull_verts:
        stats["warning"] = f"hull has {stats['verts']} points, limit {max_hull_verts}"
    return col, stats


# ---------------------------------------------------------------------------------------------
# Export with atomic replacement and duplicate suppression


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def atomic_export(target, fmt="GLB", objects=None, apply_modifiers=True, animations=True, tmp_root=None, extras=True):
    """Export into a temp folder, then replace the target files only if their content changed.
    Godot therefore never sees a half-written file and does not reimport an identical one."""
    target = os.path.abspath(target)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    tmp_root = tmp_root or os.path.dirname(target)
    os.makedirs(tmp_root, exist_ok=True)
    tmpdir = tempfile.mkdtemp(prefix=".kie-export-", dir=tmp_root)
    try:
        open(os.path.join(tmpdir, ".gdignore"), "w").close()
        out = os.path.join(tmpdir, os.path.basename(target))
        sel = set(objects) if objects is not None else None
        missing = sorted(n for n in (sel or ()) if n not in bpy.data.objects)
        if missing:
            raise ValueError(f"Objects not found: {', '.join(missing)}")
        for o in bpy.context.scene.objects:
            o.select_set(sel is None or o.name in sel)
        started = time.time()
        res = bpy.ops.export_scene.gltf(filepath=out, export_format=fmt, use_selection=sel is not None, export_apply=bool(apply_modifiers), export_yup=True, export_animations=bool(animations), export_extras=bool(extras))
        if "FINISHED" not in res:
            raise RuntimeError(f"glTF exporter returned {sorted(res)}")
        produced = [f for f in os.listdir(tmpdir) if f != ".gdignore"]
        files = []
        changed = False
        # Dependencies (.bin, textures) first, the .gltf/.glb that references them last: a reader
        # never sees a document pointing at files that are not there yet. A multi-file export is
        # still not one atomic unit; use GLB when that matters.
        main = os.path.basename(target)
        for f in sorted(produced, key=lambda n: (n == main, n)):
            src = os.path.join(tmpdir, f)
            dst = os.path.join(os.path.dirname(target), f)
            h = file_sha256(src)
            same = os.path.exists(dst) and file_sha256(dst) == h
            if not same:
                try:
                    os.replace(src, dst)
                except OSError:
                    # Temp folder on another filesystem: copy next to the target, then rename.
                    side = os.path.join(os.path.dirname(dst), f".{f}.kie-tmp")
                    shutil.copyfile(src, side)
                    os.replace(side, dst)
                changed = True
            files.append({"path": dst, "sha256": h, "bytes": os.path.getsize(dst), "replaced": not same})
        return {"path": target, "format": fmt, "files": files, "changed": changed, "bytes": sum(f["bytes"] for f in files), "ms": int((time.time() - started) * 1000)}
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


# ---------------------------------------------------------------------------------------------
# 3.1 Asset build: analysis + materials + optional LODs/collision + atomic export, one Blender run


def op_build(args):
    started = time.time()
    names = args.get("objects")
    src_objs = _mesh_objects(names)
    export_names = set(names) if names else {o.name for o in bpy.context.scene.objects if o.visible_get() or o.type != "MESH"}
    result = {"blender_version": bpy.app.version_string}
    result["analysis"] = op_analyze({"objects": [o.name for o in src_objs], "intersections": args.get("intersections", False), "max_detail": 5, "max_material_slots": args.get("max_material_slots", 4)})
    for o in result["analysis"]["objects"]:
        o["findings"] = {k: {"count": v["count"]} for k, v in o["findings"].items()}
    result["materials"] = op_materials({})
    gen = bpy.data.collections.new("KIE_Generated")
    bpy.context.scene.collection.children.link(gen)
    bake_cfg = args.get("bake")
    if bake_cfg:
        import kie_bake  # same folder; needs numpy and Cycles

        reports = []
        baked = []
        for o in src_objs:
            copy, rep = kie_bake.bake_object(o, gen, bake_cfg, args["bake_root"])
            # The baked copy takes the object's name in the export; the source is renamed in memory only.
            original = o.name
            o.name = f"{original}__kie_src"
            copy.name = original
            export_names.add(original)
            export_names.discard(o.name)
            rep["object"] = original
            reports.append(rep)
            baked.append(copy)
        src_objs = baked
        result["bake"] = {"objects": reports, "ok": not any(r["problems"] for r in reports), "estimated_vram_bytes": sum(r["estimated_vram_bytes"] for r in reports), "resolution": int(bake_cfg.get("resolution", 1024))}
    col_cfg = args.get("collision")
    if col_cfg:
        stats = []
        for o in src_objs:
            c, s = make_collision(o, col_cfg.get("mode", "convex"), gen, int(col_cfg.get("max_hull_verts", 64)), int(col_cfg.get("target_tris", 200)))
            export_names.add(c.name)
            stats.append(s)
        result["collision"] = stats
    fmt = args.get("format", "GLB")
    result["export"] = atomic_export(args["target"], fmt, sorted(export_names) if names or col_cfg or bake_cfg else None, args.get("apply_modifiers", True), args.get("animations", True), args.get("tmp_root"))
    lods = args.get("lods")
    if lods:
        report, created = make_lods(src_objs, lods["levels"], gen)
        result["lods"] = {"report": report, "files": []}
        base, ext = os.path.splitext(args["target"])
        for i in range(1, len(lods["levels"]) + 1):
            lod_names = [o.name for o in created if o.name.endswith(f"_LOD{i}")]
            t = f"{base}_lod{i}{ext}"
            r = atomic_export(t, fmt, lod_names, True, False, args.get("tmp_root"))
            result["lods"]["files"].append({"level": i, **r})
    result["ms"] = int((time.time() - started) * 1000)
    return result


def op_lod(args):
    gen = bpy.data.collections.new("KIE_Generated")
    bpy.context.scene.collection.children.link(gen)
    report, _ = make_lods(_mesh_objects(args.get("objects")), args["levels"], gen)
    return {"report": report, "note": "preview only: nothing was saved or exported"}


def op_collision(args):
    gen = bpy.data.collections.new("KIE_Generated")
    bpy.context.scene.collection.children.link(gen)
    return {"collision": [make_collision(o, args.get("mode", "convex"), gen, int(args.get("max_hull_verts", 64)), int(args.get("target_tris", 200)))[1] for o in _mesh_objects(args.get("objects"))], "note": "preview only: nothing was saved or exported"}
