# KIE texture baking. Runs INSIDE a separate Blender process.
#
# Turns any Blender material setup (procedural textures, mixed shaders, several slots) into the
# metallic-roughness texture set glTF and Godot understand, without touching the source:
#
#   - works on in-memory copies of the objects and materials; the .blend is never saved
#   - one baked material per object (all slots merged: one draw call), on a dedicated UV map
#   - channels: baseColor, metallic, roughness, emissive, alpha (baked through an emission
#     shader, so metallic surfaces keep their base color) and tangent-space normal; optional AO
#   - a channel that is the same constant on every slot is kept as a value, not a texture
#   - incremental: a content key over geometry, UVs, node trees, referenced images and settings
#     selects a cache folder; unchanged objects reuse their PNGs
#   - every image is validated (range, coverage, normal-map sanity) and hashed
import hashlib
import json
import math
import os
import time

import bpy
import numpy as np

EMIT_CHANNELS = {
    # channel: (Principled input, is_color, image colorspace)
    "baseColor": ("Base Color", True, "sRGB"),
    "metallic": ("Metallic", False, "Non-Color"),
    "roughness": ("Roughness", False, "Non-Color"),
    "emissive": ("Emission Color", True, "sRGB"),
    "alpha": ("Alpha", False, "Non-Color"),
}
DEFAULT_CHANNELS = ["baseColor", "metallic", "roughness", "normal", "emissive", "alpha"]
ALLOWED_RES = (64, 128, 256, 512, 1024, 2048, 4096)


def _principled(mat):
    if not mat or not mat.use_nodes or not mat.node_tree:
        return None, None
    outs = [n for n in mat.node_tree.nodes if n.bl_idname == "ShaderNodeOutputMaterial"]
    out = next((n for n in outs if n.is_active_output), outs[0] if outs else None)
    if not out or not out.inputs["Surface"].is_linked:
        return None, out
    node = out.inputs["Surface"].links[0].from_node
    return (node if node.bl_idname == "ShaderNodeBsdfPrincipled" else None), out


def _socket_constant(sock):
    v = sock.default_value
    try:
        return tuple(round(float(x), 6) for x in v)
    except TypeError:
        return (round(float(v), 6),)


def _tree_signature(tree, depth=0):
    """A stable description of a node tree: node types, properties, input values, links, images."""
    nodes = []
    for n in sorted(tree.nodes, key=lambda x: x.name):
        props = {}
        for p in n.bl_rna.properties:
            if p.identifier in ("rna_type", "name", "label", "location", "width", "height", "select", "dimensions", "parent", "inputs", "outputs", "internal_links", "show_options", "show_preview", "hide", "mute", "use_custom_color", "color", "width_hidden", "bl_idname", "bl_label", "bl_description", "bl_icon", "bl_static_type", "bl_width_default", "bl_width_min", "bl_width_max", "bl_height_default", "bl_height_min", "bl_height_max", "type", "location_absolute", "warning_propagation", "color_tag"):
                continue
            try:
                v = getattr(n, p.identifier)
            except Exception:
                continue
            if isinstance(v, (int, float, str, bool)):
                props[p.identifier] = v
            elif isinstance(v, bpy.types.Image):
                props[p.identifier] = _image_signature(v)
            elif isinstance(v, bpy.types.NodeTree) and depth < 6:
                props[p.identifier] = _tree_signature(v, depth + 1)
            elif isinstance(v, bpy.types.ColorRamp):
                props[p.identifier] = [v.interpolation, [[round(e.position, 6)] + [round(c, 6) for c in e.color] for e in v.elements]]
        ins = []
        for s in n.inputs:
            if s.is_linked:
                ins.append([s.identifier, "L"])
            elif hasattr(s, "default_value"):
                ins.append([s.identifier, list(_socket_constant(s))])
        nodes.append([n.name, n.bl_idname, props, ins])
    links = sorted([l.from_node.name, l.from_socket.identifier, l.to_node.name, l.to_socket.identifier] for l in tree.links)
    return [nodes, links]


def _image_signature(img):
    path = bpy.path.abspath(img.filepath) if img.filepath else ""
    if img.packed_file is not None:
        return ["packed", img.name, img.packed_file.size, list(img.size)]
    if path and os.path.exists(path):
        st = os.stat(path)
        return ["file", os.path.basename(path), st.st_size, int(st.st_mtime)]
    return ["generated", img.name, list(img.size), img.generated_type]


def _mesh_signature(me):
    h = hashlib.sha256()
    for attr, n, dtype, src in (("co", 3, np.float32, me.vertices), ("material_index", 1, np.int32, me.polygons), ("loop_total", 1, np.int32, me.polygons), ("vertex_index", 1, np.int32, me.loops)):
        a = np.empty(len(src) * n, dtype=dtype)
        src.foreach_get(attr, a)
        h.update(a.tobytes())
    return h.hexdigest()


def _uv_hash(me, layer):
    a = np.empty(len(me.loops) * 2, dtype=np.float32)
    me.uv_layers[layer].data.foreach_get("uv", a)
    return hashlib.sha256(np.round(a, 5).tobytes()).hexdigest()


def _sha_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _image_stats(img, channel):
    w, h = img.size
    px = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    px = px.reshape(-1, 4)
    rgb = px[:, :3]
    stats = {"min": [round(float(x), 4) for x in rgb.min(axis=0)], "max": [round(float(x), 4) for x in rgb.max(axis=0)], "mean": [round(float(x), 4) for x in rgb.mean(axis=0)]}
    problems = []
    if not np.isfinite(px).all():
        problems.append("contains NaN or infinite texels")
    if channel == "normal":
        lit = rgb[(rgb.sum(axis=1) > 0.01)]
        if len(lit):
            m = lit.mean(axis=0)
            stats["mean_covered"] = [round(float(x), 4) for x in m]
            if not (m[2] > 0.6 and abs(m[0] - 0.5) < 0.2 and abs(m[1] - 0.5) < 0.2):
                problems.append("does not look like a tangent-space normal map (mean should be near 0.5, 0.5, 1.0)")
    elif channel == "baseColor" and float(rgb.max()) < 1e-4:
        problems.append("base color is entirely black")
    return stats, problems


def _coverage(obj, uv_name, size=128):
    """Fraction of the texture covered by UV islands (rasterised bounding approximation by area)."""
    me = obj.data
    uv = me.uv_layers[uv_name].data
    area = 0.0
    outside = 0
    for p in me.polygons:
        pts = [uv[i].uv for i in p.loop_indices]
        a = 0.0
        for i in range(len(pts)):
            x0, y0 = pts[i]
            x1, y1 = pts[(i + 1) % len(pts)]
            a += x0 * y1 - x1 * y0
            if x0 < -1e-4 or x0 > 1.0001 or y0 < -1e-4 or y0 > 1.0001:
                outside += 1
        area += abs(a) / 2
    return round(min(1.0, area), 4), outside


def _bake_uv(copy, mode, margin):
    me = copy.data
    if mode == "existing":
        if not me.uv_layers:
            raise ValueError(f"{copy.name}: uv='existing' but the mesh has no UV map")
        return me.uv_layers.active.name
    # Keep the NAME, not the layer object: edit mode and unwrapping reallocate the mesh's attribute
    # storage, after which an old layer reference can read another attribute's name (seen as an
    # intermittent KeyError "sharp_face" under load). Look the layer up again by name afterwards.
    name = me.uv_layers.new(name="KIE_Bake").name
    me.uv_layers.active = me.uv_layers[name]
    me.uv_layers[name].active_render = True
    for o in bpy.context.scene.objects:
        o.select_set(False)
    copy.select_set(True)
    bpy.context.view_layer.objects.active = copy
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=margin, correct_aspect=True)
    bpy.ops.object.mode_set(mode="OBJECT")
    if name not in copy.data.uv_layers:
        raise RuntimeError(f"{copy.name}: the bake UV map disappeared during unwrapping")
    return name


def _new_image(name, res, colorspace):
    img = bpy.data.images.new(name, res, res, alpha=False, float_buffer=False)
    img.colorspace_settings.name = colorspace
    return img


def _prepare_slot_materials(copy):
    """Give the copy its own material datablocks so the bake never edits shared materials."""
    for slot in copy.material_slots:
        if slot.material:
            slot.material = slot.material.copy()
    if not copy.material_slots or all(s.material is None for s in copy.material_slots):
        m = bpy.data.materials.new(f"{copy.name}_default")
        m.use_nodes = True
        if copy.material_slots:
            copy.material_slots[0].material = m
        else:
            copy.data.materials.append(m)
    for slot in copy.material_slots:
        if slot.material is None:
            m = bpy.data.materials.new(f"{copy.name}_empty")
            m.use_nodes = True
            slot.material = m
        if not slot.material.use_nodes:
            color = tuple(slot.material.diffuse_color)
            slot.material.use_nodes = True
            p, _ = _principled(slot.material)
            if p:
                p.inputs["Base Color"].default_value = color


def _channel_plan(copy, channels):
    """Per channel: bake it, or keep one constant. Also lists what cannot be represented."""
    plan = {}
    notes = []
    mats = [s.material for s in copy.material_slots]
    principled = [_principled(m)[0] for m in mats]
    for m, p in zip(mats, principled):
        if p is None:
            notes.append(f"{m.name}: not a Principled BSDF at the output; its appearance is baked through the base color/normal passes only")
    for ch in channels:
        if ch in ("normal", "occlusion"):
            continue
        sock_name = EMIT_CHANNELS[ch][0]
        values = set()
        linked = False
        for p in principled:
            if p is None:
                linked = True
                continue
            s = p.inputs.get(sock_name)
            if s is None:
                continue
            if s.is_linked:
                linked = True
            else:
                v = _socket_constant(s)
                if ch == "emissive":
                    st = p.inputs.get("Emission Strength")
                    strength = 0.0 if st is None else (1.0 if st.is_linked else float(st.default_value))
                    v = tuple(round(x * strength, 6) for x in v[:3])
                values.add(v)
        if linked or len(values) > 1:
            plan[ch] = {"bake": True}
        else:
            plan[ch] = {"bake": False, "value": list(next(iter(values))) if values else None}
    if "normal" in channels:
        needs = any(p is None or p.inputs["Normal"].is_linked for p in principled)
        plan["normal"] = {"bake": bool(needs)} if needs else {"bake": False, "value": None}
    if "occlusion" in channels:
        plan["occlusion"] = {"bake": True}
    return plan, notes


def _bake_emit(copy, ch, img, samples):
    """Route the channel's source into an Emission shader on every slot and bake EMIT."""
    sock_name, is_color, _ = EMIT_CHANNELS[ch]
    restore = []
    for slot in copy.material_slots:
        mat = slot.material
        tree = mat.node_tree
        p, out = _principled(mat)
        if out is None:
            out = tree.nodes.new("ShaderNodeOutputMaterial")
        emit = tree.nodes.new("ShaderNodeEmission")
        emit.inputs["Strength"].default_value = 1.0
        surface = out.inputs["Surface"]
        old = surface.links[0].from_socket if surface.is_linked else None
        if p is not None and sock_name in p.inputs:
            s = p.inputs[sock_name]
            if s.is_linked:
                tree.links.new(s.links[0].from_socket, emit.inputs["Color"])
            else:
                v = _socket_constant(s)
                emit.inputs["Color"].default_value = (v[0], v[1], v[2], 1.0) if len(v) >= 3 else (v[0], v[0], v[0], 1.0)
            if ch == "emissive":
                st = p.inputs.get("Emission Strength")
                if st is not None and not st.is_linked:
                    emit.inputs["Strength"].default_value = float(st.default_value)
        elif old is not None and ch == "baseColor":
            # Non-Principled shader: there is no base color socket. Fall back to the diffuse color pass.
            tree.nodes.remove(emit)
            restore.append((tree, None, out, old))
            continue
        else:
            default = {"baseColor": 0.8, "metallic": 0.0, "roughness": 0.5, "emissive": 0.0, "alpha": 1.0}[ch]
            emit.inputs["Color"].default_value = (default, default, default, 1.0)
        tree.links.new(emit.outputs["Emission"], surface)
        restore.append((tree, emit, out, old))
    fallback = any(e is None for (_t, e, _o, _old) in restore)
    _run_bake(copy, img, "DIFFUSE" if fallback else "EMIT", samples, {"COLOR"} if fallback else None)
    for tree, emit, out, old in restore:
        if emit is not None:
            if old is not None:
                tree.links.new(old, out.inputs["Surface"])
            tree.nodes.remove(emit)


def _run_bake(copy, img, bake_type, samples, pass_filter=None, margin_px=8):
    targets = []
    for slot in copy.material_slots:
        tree = slot.material.node_tree
        node = tree.nodes.new("ShaderNodeTexImage")
        node.image = img
        for n in tree.nodes:
            n.select = False
        node.select = True
        tree.nodes.active = node
        targets.append((tree, node))
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.seed = 0
    scene.cycles.use_denoising = False
    for o in scene.objects:
        o.select_set(False)
    copy.select_set(True)
    bpy.context.view_layer.objects.active = copy
    kwargs = {"type": bake_type, "margin": margin_px, "use_clear": True, "target": "IMAGE_TEXTURES"}
    if pass_filter:
        kwargs["pass_filter"] = pass_filter
    if bake_type == "NORMAL":
        kwargs["normal_space"] = "TANGENT"
    res = bpy.ops.object.bake(**kwargs)
    for tree, node in targets:
        tree.nodes.remove(node)
    if "FINISHED" not in res:
        raise RuntimeError(f"bake {bake_type} returned {sorted(res)}")


def _save_png(img, path):
    img.filepath_raw = path
    img.file_format = "PNG"
    img.save()


def _baked_material(name, plan, images, source_mat):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    tree = mat.node_tree
    p = tree.nodes["Principled BSDF"]

    def tex(ch):
        n = tree.nodes.new("ShaderNodeTexImage")
        n.image = images[ch]
        return n

    for ch, (sock, is_color, _cs) in EMIT_CHANNELS.items():
        if ch not in plan:
            continue
        if plan[ch]["bake"]:
            tree.links.new(tex(ch).outputs["Color"], p.inputs[sock])
            if ch == "emissive" and "Emission Strength" in p.inputs:
                p.inputs["Emission Strength"].default_value = 1.0
        elif plan[ch].get("value") is not None:
            v = plan[ch]["value"]
            if ch == "emissive":
                p.inputs[sock].default_value = (v[0], v[1], v[2], 1.0)
                if "Emission Strength" in p.inputs:
                    p.inputs["Emission Strength"].default_value = 1.0 if any(v) else 0.0
            elif is_color:
                p.inputs[sock].default_value = (v[0], v[1], v[2], 1.0)
            else:
                p.inputs[sock].default_value = v[0]
    if plan.get("normal", {}).get("bake"):
        nm = tree.nodes.new("ShaderNodeNormalMap")
        tree.links.new(tex("normal").outputs["Color"], nm.inputs["Color"])
        tree.links.new(nm.outputs["Normal"], p.inputs["Normal"])
    if plan.get("occlusion", {}).get("bake"):
        # glTF convention: occlusion is read from a group named "glTF Material Output".
        grp = bpy.data.node_groups.get("glTF Material Output")
        if grp is None:
            grp = bpy.data.node_groups.new("glTF Material Output", "ShaderNodeTree")
            if hasattr(grp, "interface"):
                grp.interface.new_socket("Occlusion", in_out="INPUT", socket_type="NodeSocketFloat")
            else:
                grp.inputs.new("NodeSocketFloat", "Occlusion")
        g = tree.nodes.new("ShaderNodeGroup")
        g.node_tree = grp
        tree.links.new(tex("occlusion").outputs["Color"], g.inputs["Occlusion"])
    if source_mat is not None:
        for attr in ("blend_method", "surface_render_method", "use_backface_culling", "alpha_threshold"):
            if hasattr(source_mat, attr):
                try:
                    setattr(mat, attr, getattr(source_mat, attr))
                except Exception:
                    pass
    return mat


def bake_object(src, collection, cfg, out_root):
    """Returns (baked copy with one material, report). `src` is not modified."""
    from kie_assets import _baked_copy  # same folder

    res = int(cfg.get("resolution", 1024))
    if res not in ALLOWED_RES:
        raise ValueError(f"bake resolution must be one of {ALLOWED_RES}")
    samples = max(1, min(int(cfg.get("samples", 4)), 256))
    channels = cfg.get("channels") or DEFAULT_CHANNELS
    bad = [c for c in channels if c not in EMIT_CHANNELS and c not in ("normal", "occlusion")]
    if bad:
        raise ValueError(f"unknown bake channels: {', '.join(bad)}")
    uv_mode = cfg.get("uv", "smart")
    started = time.time()
    copy = _baked_copy(src, f"{src.name}__kie_bake", collection)
    source_mats = [s.material for s in src.material_slots]
    _prepare_slot_materials(copy)
    uv_name = _bake_uv(copy, uv_mode, float(cfg.get("island_margin", 0.02)))
    plan, notes = _channel_plan(copy, channels)
    signature = json.dumps([_mesh_signature(copy.data), [_tree_signature(s.material.node_tree) for s in copy.material_slots], res, samples, sorted(channels), uv_mode, bpy.app.version_string], sort_keys=True, default=str)
    key = hashlib.sha256(signature.encode()).hexdigest()
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in src.name)
    folder = os.path.join(out_root, f"{safe}-{key[:16]}")
    manifest_path = os.path.join(folder, "bake.json")
    uv_hash = _uv_hash(copy.data, uv_name)
    cached = None
    if os.path.exists(manifest_path) and not cfg.get("force"):
        try:
            with open(manifest_path) as f:
                m = json.load(f)
            ok = m.get("key") == key and m.get("uv_hash") == uv_hash and all(os.path.exists(os.path.join(folder, i["file"])) and _sha_file(os.path.join(folder, i["file"])) == i["sha256"] for i in m["images"].values())
            cached = m if ok else None
        except Exception:
            cached = None
    images = {}
    report_images = {}
    problems = []
    os.makedirs(folder, exist_ok=True)
    to_bake = [ch for ch in channels if plan.get(ch, {}).get("bake")]
    for ch in to_bake:
        cs = "Non-Color" if ch in ("normal", "occlusion") else EMIT_CHANNELS[ch][2]
        path = os.path.join(folder, f"{safe}_{ch}.png")
        if cached:
            img = bpy.data.images.load(path)
            img.colorspace_settings.name = cs
            info = cached["images"][ch]
        else:
            img = _new_image(f"{safe}_{ch}", res, cs)
            if ch == "normal":
                _run_bake(copy, img, "NORMAL", samples)
            elif ch == "occlusion":
                _run_bake(copy, img, "AO", max(samples, 16))
            else:
                _bake_emit(copy, ch, img, samples)
            stats, probs = _image_stats(img, ch)
            _save_png(img, path)
            info = {"file": os.path.basename(path), "sha256": _sha_file(path), "bytes": os.path.getsize(path), "size": [res, res], "colorspace": cs, "stats": stats, "problems": probs}
        images[ch] = img
        report_images[ch] = info
        problems += [f"{ch}: {p}" for p in info.get("problems", [])]
    coverage, outside = _coverage(copy, uv_name)
    if coverage < 0.25:
        problems.append(f"UV islands cover only {coverage:.0%} of the texture: wasted texels")
    if outside:
        problems.append(f"{outside} faces have UVs outside 0-1: they bake onto wrapped texels")
    baked = _baked_material(f"{src.name}_baked", plan, images, next((m for m in source_mats if m), None))
    # Replace the copy's slots with the single baked material.
    copy.data.materials.clear()
    copy.data.materials.append(baked)
    for p in copy.data.polygons:
        p.material_index = 0
    copy["kie_generated"] = "baked"
    manifest = {"key": key, "uv_hash": uv_hash, "images": report_images}
    if not cached:
        tmp = manifest_path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(manifest, f)
        os.replace(tmp, manifest_path)
    report = {
        "object": src.name,
        "cached": bool(cached),
        "key": key[:16],
        "folder": folder,
        "resolution": res,
        "samples": samples,
        "uv": {"mode": uv_mode, "layer": uv_name, "coverage": coverage},
        "source_materials": [m.name if m else None for m in source_mats],
        "channels": {ch: ({"baked": True, **report_images[ch]} if plan[ch]["bake"] else {"baked": False, "value": plan[ch].get("value")}) for ch in plan},
        "notes": notes,
        "problems": problems,
        "estimated_vram_bytes": sum(int(res * res * 4 * 4 / 3) for _ in to_bake),
        "ms": int((time.time() - started) * 1000),
    }
    return copy, report


def op_bake(args):
    """Bake to PNG files only (no export). Nothing in the .blend changes."""
    from kie_assets import _mesh_objects

    col = bpy.data.collections.new("KIE_Bake")
    bpy.context.scene.collection.children.link(col)
    reports = [bake_object(o, col, args, args["out_root"])[1] for o in _mesh_objects(args.get("objects"))]
    return {"objects": reports, "ok": not any(r["problems"] for r in reports)}
