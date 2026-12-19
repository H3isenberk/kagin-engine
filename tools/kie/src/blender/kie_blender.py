# KIE Blender bridge: runs INSIDE a separate Blender process (never imported by KIE itself).
#
#   blender --background --factory-startup --disable-autoexec [file.blend] \
#           --python-exit-code 3 --python kie_blender.py -- <request.json> <response.json>
#
# The request is {"op": ..., "args": {...}}; the response is {"ok": true, "result": ...} or
# {"ok": false, "error": "..."}. Ops: info, lint, export_gltf, run_script, live.
# "live" is used when KIE opens Blender with its UI: it registers a save handler that re-exports
# glTF for the links KIE gave it, so Godot reimports the asset when the person saves in Blender.
#
# This file talks to Blender only through its public Python API (bpy); it is KIE's own code.
import json
import os
import sys
import time
import traceback

import bpy

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kie_assets  # noqa: E402  (KIE's own modules next to this file)
import kie_model  # noqa: E402
import kie_procgen  # noqa: E402

try:
    import kie_bake  # noqa: E402  (needs numpy, which official Blender builds bundle)
except Exception as _bake_error:  # reported when a bake is requested
    kie_bake = None
    _BAKE_IMPORT_ERROR = str(_bake_error)


def _argv_after_dashes():
    argv = sys.argv
    return argv[argv.index("--") + 1:] if "--" in argv else []


def _r(v, n=4):
    return round(float(v), n)


def _vec(v, n=4):
    return [_r(x, n) for x in v]


# ---------------------------------------------------------------------------------------------
# info


def _mesh_stats(mesh):
    tris = 0
    ngons = 0
    for p in mesh.polygons:
        n = len(p.vertices)
        tris += n - 2
        if n > 4:
            ngons += 1
    return {
        "verts": len(mesh.vertices),
        "edges": len(mesh.edges),
        "faces": len(mesh.polygons),
        "tris": tris,
        "ngons": ngons,
        "uv_layers": [uv.name for uv in mesh.uv_layers],
        "color_attributes": [c.name for c in getattr(mesh, "color_attributes", [])],
    }


def _evaluated_tris(obj, depsgraph):
    """Triangle count after modifiers (what an export with modifiers applied would contain)."""
    try:
        ev = obj.evaluated_get(depsgraph)
        me = ev.to_mesh()
    except Exception:
        return None
    try:
        return sum(len(p.vertices) - 2 for p in me.polygons)
    finally:
        ev.to_mesh_clear()


def _image_info(img):
    path = img.filepath
    abspath = bpy.path.abspath(path) if path else ""
    packed = img.packed_file is not None
    return {
        "name": img.name,
        "filepath": path,
        "packed": packed,
        "exists": packed or (bool(abspath) and os.path.exists(abspath)) or img.source == "GENERATED",
        "source": img.source,
        "size": list(img.size),
        "users": img.users,
    }


def _material_info(mat):
    images = []
    nodes = []
    if mat.use_nodes and mat.node_tree:
        for node in mat.node_tree.nodes:
            nodes.append(node.bl_idname)
            if node.bl_idname == "ShaderNodeTexImage" and node.image:
                images.append(node.image.name)
    return {
        "name": mat.name,
        "users": mat.users,
        "use_nodes": mat.use_nodes,
        "node_types": sorted(set(nodes)),
        "images": images,
        "blend_method": getattr(mat, "blend_method", None),
    }


def op_info(args):
    limit = int(args.get("limit", 200))
    with_evaluated = bool(args.get("evaluated", True))
    depsgraph = bpy.context.evaluated_depsgraph_get() if with_evaluated else None
    scene = bpy.context.scene
    objects = []
    totals = {"objects": 0, "meshes": 0, "verts": 0, "faces": 0, "tris": 0, "tris_evaluated": 0, "ngons": 0}
    by_type = {}
    for obj in scene.objects:
        totals["objects"] += 1
        by_type[obj.type] = by_type.get(obj.type, 0) + 1
        entry = {
            "name": obj.name,
            "type": obj.type,
            "parent": obj.parent.name if obj.parent else None,
            "collection": obj.users_collection[0].name if obj.users_collection else None,
            "location": _vec(obj.location),
            "rotation_euler": _vec(obj.rotation_euler),
            "scale": _vec(obj.scale),
            "dimensions": _vec(obj.dimensions),
            "visible": not obj.hide_render,
            "modifiers": [{"name": m.name, "type": m.type} for m in obj.modifiers],
            "materials": [s.material.name if s.material else None for s in obj.material_slots],
        }
        if obj.type == "MESH" and obj.data:
            stats = _mesh_stats(obj.data)
            entry["mesh"] = obj.data.name
            entry.update(stats)
            entry["vertex_groups"] = len(obj.vertex_groups)
            entry["shape_keys"] = len(obj.data.shape_keys.key_blocks) if obj.data.shape_keys else 0
            totals["meshes"] += 1
            for k in ("verts", "faces", "tris", "ngons"):
                totals[k] += stats[k]
            if depsgraph is not None:
                te = _evaluated_tris(obj, depsgraph)
                entry["tris_evaluated"] = te
                totals["tris_evaluated"] += te if te is not None else stats["tris"]
        elif obj.type == "ARMATURE" and obj.data:
            entry["bones"] = len(obj.data.bones)
        elif obj.type == "LIGHT" and obj.data:
            entry["light"] = {"type": obj.data.type, "energy": _r(obj.data.energy)}
        elif obj.type == "CAMERA" and obj.data:
            entry["camera"] = {"type": obj.data.type, "lens": _r(obj.data.lens)}
        if obj.animation_data and obj.animation_data.action:
            entry["action"] = obj.animation_data.action.name
        objects.append(entry)
    if not with_evaluated:
        totals.pop("tris_evaluated")
    actions = [{"name": a.name, "frame_range": _vec(a.frame_range, 2), "users": a.users} for a in bpy.data.actions]
    return {
        "file": bpy.data.filepath or None,
        "blender_version": bpy.app.version_string,
        "scene": {
            "name": scene.name,
            "scenes": [s.name for s in bpy.data.scenes],
            "frame_start": scene.frame_start,
            "frame_end": scene.frame_end,
            "fps": _r(scene.render.fps / scene.render.fps_base, 3),
            "unit_system": scene.unit_settings.system,
            "unit_scale": _r(scene.unit_settings.scale_length),
        },
        "totals": totals,
        "object_types": by_type,
        "objects": objects[:limit],
        "objects_truncated": max(0, len(objects) - limit),
        "materials": [_material_info(m) for m in bpy.data.materials],
        "images": [_image_info(i) for i in bpy.data.images if i.type == "IMAGE"],
        "actions": actions,
        "collections": [{"name": c.name, "objects": len(c.objects)} for c in bpy.data.collections],
    }


# ---------------------------------------------------------------------------------------------
# lint: problems that commonly break or bloat a Godot import


def op_lint(args):
    info = op_info({"limit": 100000, "evaluated": True})
    max_tris_object = args.get("max_tris_object")
    max_tris_total = args.get("max_tris_total")
    issues = []

    def add(severity, code, message, obj=None):
        issues.append({"severity": severity, "code": code, "object": obj, "message": message})

    for o in info["objects"]:
        name = o["name"]
        sx, sy, sz = o["scale"]
        if min(sx, sy, sz) < 0:
            add("error", "negative_scale", "Negative scale flips normals and breaks physics shapes in Godot. Apply scale (Ctrl+A) and fix normals.", name)
        elif any(abs(s - 1.0) > 1e-3 for s in (sx, sy, sz)) and o["type"] == "MESH":
            add("warning", "unapplied_scale", f"Scale {o['scale']} is not applied. Apply it so collision shapes and physics match the visible mesh.", name)
        if o["type"] != "MESH":
            continue
        if o.get("faces", 0) == 0:
            add("warning", "empty_mesh", "Mesh has no faces.", name)
        if o.get("ngons"):
            add("info", "ngons", f"{o['ngons']} faces have more than 4 sides; triangulation on export may shade badly.", name)
        if o.get("faces") and not o.get("uv_layers"):
            add("warning", "no_uv", "Mesh has no UV map: textures and lightmaps cannot be applied.", name)
        if o.get("faces") and (not o["materials"] or all(m is None for m in o["materials"])):
            add("info", "no_material", "Mesh has no material; Godot will use the default material.", name)
        tris = o.get("tris_evaluated") or o.get("tris", 0)
        if max_tris_object and tris > int(max_tris_object):
            add("error", "tris_over_budget", f"{tris} triangles after modifiers, budget {max_tris_object}.", name)
        for m in o["modifiers"]:
            if m["type"] in ("SUBSURF", "MULTIRES"):
                add("info", "heavy_modifier", f"{m['type']} modifier '{m['name']}' multiplies triangle count when applied on export.", name)
    if max_tris_total and info["totals"].get("tris_evaluated", 0) > int(max_tris_total):
        add("error", "scene_over_budget", f"Scene has {info['totals']['tris_evaluated']} triangles after modifiers, budget {max_tris_total}.")
    for img in info["images"]:
        if not img["exists"]:
            add("error", "missing_texture", f"Image '{img['name']}' points to a missing file: {img['filepath']}")
        elif img["filepath"] and not img["packed"] and os.path.isabs(img["filepath"]) and not img["filepath"].startswith("//"):
            add("warning", "absolute_texture_path", f"Image '{img['name']}' uses an absolute path; it will break on another machine. Make paths relative or pack the image.")
    for mat in info["materials"]:
        if mat["users"] == 0:
            add("info", "unused_material", f"Material '{mat['name']}' has no users.")
    if abs(info["scene"]["unit_scale"] - 1.0) > 1e-6:
        add("warning", "unit_scale", f"Scene unit scale is {info['scene']['unit_scale']}; Godot expects 1 Blender unit = 1 metre.")
    counts = {}
    for i in issues:
        counts[i["severity"]] = counts.get(i["severity"], 0) + 1
    return {"ok": counts.get("error", 0) == 0, "counts": counts, "issues": issues, "totals": info["totals"]}


# ---------------------------------------------------------------------------------------------
# export


def op_export_gltf(args):
    fmt = args.get("format", "GLB")
    if fmt not in ("GLB", "GLTF_SEPARATE"):
        raise ValueError("format must be GLB or GLTF_SEPARATE")
    return kie_assets.atomic_export(args["path"], fmt, args.get("objects"), args.get("apply_modifiers", True), args.get("animations", True), args.get("tmp_root"))


# ---------------------------------------------------------------------------------------------
# run_script (KIE gates this before Blender is ever started)


def op_run_script(args):
    code = args["code"]
    env = {"__name__": "__kie_script__", "bpy": bpy, "result": None, "args": args.get("script_args", {})}
    exec(compile(code, args.get("name", "<kie-script>"), "exec"), env)
    out = {"result": env.get("result")}
    if args.get("save"):
        bpy.ops.wm.save_mainfile()
        out["saved"] = bpy.data.filepath
    try:
        json.dumps(out)
    except TypeError:
        out["result"] = repr(out["result"])
    return out


# ---------------------------------------------------------------------------------------------
# live: Blender with UI, opened by KIE. Re-export linked targets every time the file is saved.


def _live_export(links, status_path, tmp_root=None):
    results = []
    for link in links:
        try:
            r = kie_assets.atomic_export(link["target"], link.get("format", "GLB"), link.get("objects"), link.get("apply_modifiers", True), link.get("animations", True), tmp_root)
            results.append({"target": link["target"], "ok": True, "bytes": r["bytes"], "changed": r["changed"], "sha256": r["files"][0]["sha256"]})
        except Exception as e:  # keep Blender usable whatever happens
            results.append({"target": link["target"], "ok": False, "error": str(e)})
    if status_path:
        prev = {}
        try:
            with open(status_path) as f:
                prev = json.load(f)
        except Exception:
            pass
        entry = {"time": time.time(), "blend": bpy.data.filepath, "results": results, "exports": prev.get("exports", 0) + 1, "unchanged_skips": prev.get("unchanged_skips", 0) + sum(1 for r in results if r.get("ok") and not r.get("changed"))}
        tmp = status_path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(entry, f)
        os.replace(tmp, status_path)
    return results


def op_live(args):
    """Registered in a Blender KIE opened. Saves are debounced (a burst of saves gives one export),
    exports are atomic and skipped when the output is byte-identical, the handler never saves
    (no save/export loop) and ignores saves of any other file."""
    links = [l for l in args.get("links", []) if not str(l.get("target", "")).lower().endswith(".blend")]
    status_path = args.get("status_path")
    tmp_root = args.get("tmp_root")
    source = os.path.realpath(args["source"]) if args.get("source") else None
    debounce = float(args.get("debounce_seconds", 0.75))
    state = {"busy": False, "pending": False}

    def run():
        state["pending"] = False
        if state["busy"]:
            return None
        state["busy"] = True
        try:
            _live_export(links, status_path, tmp_root)
        finally:
            state["busy"] = False
        return None

    @bpy.app.handlers.persistent
    def kie_save_post(*_):
        # Only for the file KIE opened: the person may open or save other files in this Blender.
        if source and os.path.realpath(bpy.data.filepath or "") != source:
            return
        if bpy.app.background or debounce <= 0:
            run()
        elif not state["pending"]:
            state["pending"] = True
            bpy.app.timers.register(run, first_interval=debounce)

    bpy.app.handlers.save_post.append(kie_save_post)
    return {"registered": True, "links": len(links), "debounce_seconds": debounce}


def _need_bake():
    if kie_bake is None:
        raise RuntimeError(f"texture baking is unavailable in this Blender: {_BAKE_IMPORT_ERROR}")
    return kie_bake


def op_selftest(_args):
    """What this Blender can do for KIE. Cheap; used by `kie blender status --check` and the doctor."""
    out = {"blender_version": bpy.app.version_string, "python": sys.version.split()[0], "background": bpy.app.background}
    try:
        import numpy

        out["numpy"] = numpy.__version__
    except Exception as e:
        out["numpy"] = None
        out["numpy_error"] = str(e)
    out["gltf_exporter"] = hasattr(bpy.ops.export_scene, "gltf") and "gltf" in dir(bpy.ops.export_scene)
    try:
        import io_scene_gltf2  # noqa: F401

        out["gltf_addon_importable"] = True
    except Exception as e:
        out["gltf_addon_importable"] = False
        out["gltf_addon_error"] = str(e)
    try:
        bpy.context.scene.render.engine = "CYCLES"
        out["cycles"] = bpy.context.scene.render.engine == "CYCLES"
    except Exception as e:
        out["cycles"] = False
        out["cycles_error"] = str(e)
    out["baking"] = bool(out.get("cycles")) and kie_bake is not None
    problems = []
    if not out["numpy"]:
        problems.append("numpy is missing in Blender's Python: the glTF exporter and baking need it (distribution packages: install python3-numpy; official builds bundle it)")
    if not out.get("gltf_addon_importable"):
        problems.append("the glTF add-on (io_scene_gltf2) cannot be imported: exports will fail")
    if not out.get("cycles"):
        problems.append("Cycles is not available: texture baking is disabled")
    out["problems"] = problems
    out["ok"] = not problems
    return out


OPS = {
    "info": op_info,
    "lint": op_lint,
    "export_gltf": op_export_gltf,
    "run_script": op_run_script,
    "live": op_live,
    "analyze": kie_assets.op_analyze,
    "materials": kie_assets.op_materials,
    "lod": kie_assets.op_lod,
    "collision": kie_assets.op_collision,
    "build": kie_assets.op_build,
    "bake": lambda a: _need_bake().op_bake(a),
    "selftest": lambda a: op_selftest(a),
    "procgen": kie_procgen.op_procgen,
    "model": kie_model.op_model,
    "look": kie_model.op_look,
    "procgen_list": kie_procgen.op_procgen_list,
}


def main():
    rest = _argv_after_dashes()
    if len(rest) < 2:
        print("kie_blender.py: expected <request.json> <response.json> after --", file=sys.stderr)
        sys.exit(2)
    req_path, res_path = rest[0], rest[1]
    with open(req_path) as f:
        req = json.load(f)
    op = req.get("op")
    # Orphan protection: if KIE dies or stops waiting, the kernel ends this Blender at the deadline
    # even while a long operator holds the interpreter (POSIX only; not used for the UI session).
    deadline = req.get("deadline_s")
    if deadline and op != "live":
        try:
            import signal

            signal.signal(signal.SIGALRM, signal.SIG_DFL)
            signal.alarm(max(1, int(deadline)))
        except Exception:
            pass
    try:
        if op not in OPS:
            raise ValueError(f"unknown op {op}")
        res = {"ok": True, "result": OPS[op](req.get("args") or {})}
    except Exception as e:
        res = {"ok": False, "error": f"{type(e).__name__}: {e}", "trace": traceback.format_exc()[-2000:]}
    with open(res_path, "w") as f:
        json.dump(res, f)


if __name__ == "__main__":
    main()
