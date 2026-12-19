# KIE procedural asset factory (3.7). Runs INSIDE a separate Blender process.
# Every generator is seeded and deterministic: the same generator, parameters and seed give the
# same geometry. Output is one mesh object per asset (one material slot per material, so one draw
# call per material), metres, origin at the ground centre, transforms applied, planar UVs at
# 1 UV unit per metre (tiling textures). All geometry is KIE's own; no third-party assets.
import math
import random

import bmesh
import bpy
from mathutils import Vector

PALETTE = {
    "concrete": ((0.55, 0.55, 0.53, 1), 0.9, 0.0),
    "brick": ((0.45, 0.2, 0.15, 1), 0.85, 0.0),
    "glass": ((0.15, 0.22, 0.28, 1), 0.08, 0.0),
    "steel": ((0.5, 0.52, 0.55, 1), 0.4, 1.0),
    "rust": ((0.42, 0.2, 0.1, 1), 0.8, 0.3),
    "paint_red": ((0.6, 0.08, 0.05, 1), 0.6, 0.2),
    "paint_blue": ((0.05, 0.2, 0.55, 1), 0.6, 0.2),
    "paint_green": ((0.1, 0.4, 0.15, 1), 0.6, 0.2),
    "paint_yellow": ((0.8, 0.6, 0.05, 1), 0.6, 0.2),
    "asphalt": ((0.08, 0.08, 0.08, 1), 0.95, 0.0),
    "marking": ((0.9, 0.9, 0.85, 1), 0.7, 0.0),
    "wood": ((0.45, 0.3, 0.17, 1), 0.85, 0.0),
    "rubber": ((0.03, 0.03, 0.03, 1), 0.9, 0.0),
    "light": ((1.0, 0.95, 0.8, 1), 0.3, 0.0),
}


def _material(name):
    mat = bpy.data.materials.get(f"KIE_{name}")
    if mat:
        return mat
    color, rough, metal = PALETTE[name]
    mat = bpy.data.materials.new(f"KIE_{name}")
    mat.use_nodes = True
    p = mat.node_tree.nodes.get("Principled BSDF")
    p.inputs["Base Color"].default_value = color
    p.inputs["Roughness"].default_value = rough
    p.inputs["Metallic"].default_value = metal
    if name == "light":
        p.inputs["Emission Color"].default_value = color
        p.inputs["Emission Strength"].default_value = 5.0
    return mat


class Builder:
    def __init__(self):
        self.bm = bmesh.new()
        self.mats = []

    def _mi(self, mat):
        if mat not in self.mats:
            self.mats.append(mat)
        return self.mats.index(mat)

    def box(self, mn, mx, mat):
        mn, mx = Vector(mn), Vector(mx)
        if any(mx[i] - mn[i] <= 1e-6 for i in range(3)):
            return
        res = bmesh.ops.create_cube(self.bm, size=1.0)
        for v in res["verts"]:
            v.co = Vector(((mn.x + mx.x) / 2 + v.co.x * (mx.x - mn.x), (mn.y + mx.y) / 2 + v.co.y * (mx.y - mn.y), (mn.z + mx.z) / 2 + v.co.z * (mx.z - mn.z)))
        mi = self._mi(mat)
        for f in {f for v in res["verts"] for f in v.link_faces}:
            f.material_index = mi

    def cylinder(self, center, radius, depth, mat, axis="Z", segments=16):
        res = bmesh.ops.create_cone(self.bm, cap_ends=True, cap_tris=False, segments=segments, radius1=radius, radius2=radius, depth=depth)
        rot = {"Z": None, "X": ("Y", math.pi / 2), "Y": ("X", math.pi / 2)}[axis]
        for v in res["verts"]:
            co = v.co.copy()
            if rot:
                from mathutils import Matrix

                co = Matrix.Rotation(rot[1], 3, rot[0]) @ co
            v.co = co + Vector(center)
        mi = self._mi(mat)
        for f in {f for v in res["verts"] for f in v.link_faces}:
            f.material_index = mi

    def finish(self, name, collection):
        bmesh.ops.recalc_face_normals(self.bm, faces=self.bm.faces)
        uv = self.bm.loops.layers.uv.new("UVMap")
        for f in self.bm.faces:
            n = f.normal
            ax = max(range(3), key=lambda i: abs(n[i]))
            u, v = [(1, 2), (0, 2), (0, 1)][ax]
            for loop in f.loops:
                loop[uv].uv = (loop.vert.co[u], loop.vert.co[v])
        me = bpy.data.meshes.new(name)
        self.bm.to_mesh(me)
        self.bm.free()
        for m in self.mats:
            me.materials.append(_material(m))
        obj = bpy.data.objects.new(name, me)
        collection.objects.link(obj)
        return obj


# ---------------------------------------------------------------------------------------------
# Generators. Each takes (rng, params) and returns a Builder; defaults are realistic sizes.


def gen_shipping_container(rng, p):
    length = float(p.get("length", rng.choice([6.058, 12.192])))
    w, h = 2.438, float(p.get("height", 2.591))
    paint = p.get("color", rng.choice(["paint_red", "paint_blue", "paint_green", "paint_yellow"]))
    b = Builder()
    b.box((-length / 2, -w / 2, 0), (length / 2, w / 2, h), paint)
    ribs = int(length / 0.28)
    for i in range(ribs):
        x = -length / 2 + 0.15 + i * (length - 0.3) / max(1, ribs - 1)
        for side in (-1, 1):
            y0 = side * w / 2
            b.box((x - 0.05, min(y0, y0 + side * 0.03), 0.12), (x + 0.05, max(y0, y0 + side * 0.03), h - 0.12), paint)
    for x in (-length / 2, length / 2 - 0.15):  # corner posts
        for y in (-w / 2, w / 2 - 0.15):
            b.box((x, y, 0), (x + 0.15, y + 0.15, h), "steel")
    for i in range(4):  # door locking bars
        y = -w / 2 + 0.35 + i * (w - 0.7) / 3
        b.box((length / 2, y - 0.02, 0.2), (length / 2 + 0.04, y + 0.02, h - 0.2), "steel")
    return b, {"length": length, "width": w, "height": h, "color": paint}


def gen_modular_building(rng, p):
    floors = int(p.get("floors", rng.randint(2, 6)))
    bays_x = int(p.get("bays_x", rng.randint(3, 6)))
    bays_y = int(p.get("bays_y", rng.randint(2, 4)))
    bay = float(p.get("bay_width", 3.0))
    fh = float(p.get("floor_height", 3.2))
    wall = p.get("wall", rng.choice(["brick", "concrete"]))
    win_w, win_h, sill = bay * 0.55, fh * 0.5, fh * 0.3
    W, D, H = bays_x * bay, bays_y * bay, floors * fh
    b = Builder()
    t = 0.25
    for fl in range(floors + 1):  # slabs (also the roof)
        z = fl * fh
        b.box((-W / 2, -D / 2, z), (W / 2, D / 2, z + 0.2), "concrete")
    facades = [((1, 0), bays_x, W, -D / 2, -1), ((1, 0), bays_x, W, D / 2, 1), ((0, 1), bays_y, D, -W / 2, -1), ((0, 1), bays_y, D, W / 2, 1)]
    for (dx, dy), bays, span, off, side in facades:
        for fl in range(floors):
            z0 = fl * fh + 0.2
            for i in range(bays):
                a0 = -span / 2 + i * bay
                parts = [  # piers left/right, wall below and above the window
                    (a0, a0 + (bay - win_w) / 2, z0, z0 + fh - 0.2),
                    (a0 + (bay + win_w) / 2, a0 + bay, z0, z0 + fh - 0.2),
                    (a0 + (bay - win_w) / 2, a0 + (bay + win_w) / 2, z0, z0 + sill),
                    (a0 + (bay - win_w) / 2, a0 + (bay + win_w) / 2, z0 + sill + win_h, z0 + fh - 0.2),
                ]
                ground_door = fl == 0 and i == bays // 2 and side == -1 and dx == 1
                for k, (u0, u1, v0, v1) in enumerate(parts):
                    if ground_door and k == 2:
                        continue
                    lo, hi = min(off, off - side * t), max(off, off - side * t)
                    if dx:
                        b.box((u0, lo, v0), (u1, hi, v1), wall)
                    else:
                        b.box((lo, u0, v0), (hi, u1, v1), wall)
                g0, g1 = (z0, z0 + sill + win_h) if ground_door else (z0 + sill, z0 + sill + win_h)
                glo, ghi = min(off - side * t * 0.6, off - side * t * 0.5), max(off - side * t * 0.6, off - side * t * 0.5)
                u0, u1 = a0 + (bay - win_w) / 2, a0 + (bay + win_w) / 2
                if dx:
                    b.box((u0, glo, g0), (u1, ghi, g1), "glass")
                else:
                    b.box((glo, u0, g0), (ghi, u1, g1), "glass")
    for x0, y0, x1, y1 in ((-W / 2, -D / 2, W / 2, -D / 2 + 0.2), (-W / 2, D / 2 - 0.2, W / 2, D / 2), (-W / 2, -D / 2, -W / 2 + 0.2, D / 2), (W / 2 - 0.2, -D / 2, W / 2, D / 2)):
        b.box((x0, y0, H + 0.2), (x1, y1, H + 1.0), wall)  # parapet
    return b, {"floors": floors, "bays_x": bays_x, "bays_y": bays_y, "width": W, "depth": D, "height": H + 1.0, "wall": wall}


def gen_industrial_facility(rng, p):
    tanks = int(p.get("tanks", rng.randint(2, 4)))
    r = float(p.get("tank_radius", rng.uniform(2.0, 3.5)))
    h = float(p.get("tank_height", rng.uniform(6, 12)))
    gap = 1.5
    b = Builder()
    total = tanks * (2 * r + gap) - gap
    b.box((-total / 2 - 2, -r - 3, 0), (total / 2 + 2, r + 3, 0.3), "concrete")
    for i in range(tanks):
        x = -total / 2 + r + i * (2 * r + gap)
        b.cylinder((x, 0, 0.3 + h / 2), r, h, rng.choice(["steel", "rust"]), segments=24)
        b.cylinder((x, 0, 0.3 + h + 0.3), r * 0.9, 0.6, "steel", segments=24)
        if i:
            b.cylinder((x - r - gap / 2, 0, 0.3 + h * 0.3), 0.25, gap + 0.4, "steel", axis="X", segments=10)
    y = r + 1.2  # walkway with railing posts
    b.box((-total / 2, y, 0.3 + h * 0.6), (total / 2, y + 1.0, 0.3 + h * 0.6 + 0.1), "steel")
    n = max(2, int(total / 1.5))
    for i in range(n + 1):
        x = -total / 2 + i * total / n
        b.box((x - 0.03, y + 0.95, 0.3 + h * 0.6), (x + 0.03, y + 1.0, 0.3 + h * 0.6 + 1.1), "steel")
        b.box((x - 0.06, y + 0.45, 0.3), (x + 0.06, y + 0.55, 0.3 + h * 0.6), "steel")
    return b, {"tanks": tanks, "tank_radius": round(r, 3), "tank_height": round(h, 3)}


def gen_road(rng, p):
    length = float(p.get("length", 20.0))
    lanes = int(p.get("lanes", 2))
    lw = float(p.get("lane_width", 3.5))
    curb = float(p.get("curb_width", 0.3))
    W = lanes * lw
    b = Builder()
    b.box((-length / 2, -W / 2, 0), (length / 2, W / 2, 0.1), "asphalt")
    for s in (-1, 1):
        y0 = s * W / 2
        b.box((-length / 2, min(y0, y0 + s * curb), 0), (length / 2, max(y0, y0 + s * curb), 0.25), "concrete")
    dash, gap_ = 3.0, 6.0
    for k in range(1, lanes):
        y = -W / 2 + k * lw
        x = -length / 2 + 1
        while x + dash <= length / 2:
            b.box((x, y - 0.075, 0.1), (x + dash, y + 0.075, 0.105), "marking")
            x += dash + gap_
    return b, {"length": length, "lanes": lanes, "width": W + 2 * curb}


def gen_fence(rng, p):
    length = float(p.get("length", 10.0))
    spacing = float(p.get("post_spacing", 2.5))
    h = float(p.get("height", 1.2))
    mat = p.get("material", rng.choice(["wood", "steel"]))
    b = Builder()
    n = max(1, round(length / spacing))
    for i in range(n + 1):
        x = -length / 2 + i * length / n
        b.box((x - 0.05, -0.05, 0), (x + 0.05, 0.05, h), mat)
    for z in (h * 0.35, h * 0.8):
        b.box((-length / 2, -0.03, z), (length / 2, 0.03, z + 0.08), mat)
    return b, {"length": length, "posts": n + 1, "height": h, "material": mat}


def gen_street_furniture(rng, p):
    kind = p.get("kind", rng.choice(["lamp", "bench", "bollard"]))
    b = Builder()
    if kind == "lamp":
        h = float(p.get("height", rng.uniform(4.5, 6.5)))
        b.cylinder((0, 0, 0.15), 0.2, 0.3, "steel", segments=12)
        b.cylinder((0, 0, h / 2), 0.07, h, "steel", segments=10)
        b.box((-0.05, 0, h - 0.1), (0.05, 1.2, h), "steel")
        b.box((-0.15, 1.0, h - 0.2), (0.15, 1.5, h - 0.1), "light")
        info = {"height": round(h, 3)}
    elif kind == "bench":
        L = float(p.get("length", 1.8))
        for x in (-L / 2 + 0.1, L / 2 - 0.1):
            b.box((x - 0.04, -0.25, 0), (x + 0.04, 0.25, 0.45), "steel")
        for i in range(4):
            y = -0.22 + i * 0.13
            b.box((-L / 2, y, 0.45), (L / 2, y + 0.1, 0.48), "wood")
        b.box((-L / 2, 0.25, 0.55), (L / 2, 0.28, 0.9), "wood")
        info = {"length": L}
    elif kind == "bollard":
        b.cylinder((0, 0, 0.45), 0.1, 0.9, "steel", segments=12)
        b.cylinder((0, 0, 0.75), 0.105, 0.08, "paint_yellow", segments=12)
        info = {}
    else:
        raise ValueError("kind must be lamp, bench or bollard")
    return b, {"kind": kind, **info}


def gen_simple_vehicle(rng, p):
    kind = p.get("kind", rng.choice(["car", "truck"]))
    paint = p.get("color", rng.choice(["paint_red", "paint_blue", "paint_green", "paint_yellow"]))
    b = Builder()
    if kind == "car":
        L, W = 4.2, 1.8
        b.box((-L / 2, -W / 2, 0.35), (L / 2, W / 2, 0.95), paint)
        b.box((-L / 4, -W / 2 + 0.1, 0.95), (L / 5, W / 2 - 0.1, 1.45), "glass")
        wheels = [(-L / 2 + 0.75, s * (W / 2 - 0.05)) for s in (-1, 1)] + [(L / 2 - 0.75, s * (W / 2 - 0.05)) for s in (-1, 1)]
        wr = 0.33
    elif kind == "truck":
        L, W = 7.5, 2.5
        b.box((-L / 2, -W / 2, 0.6), (L / 2, W / 2, 0.9), "steel")
        b.box((L / 2 - 2.0, -W / 2, 0.9), (L / 2, W / 2, 3.0), paint)
        b.box((L / 2 - 0.05, -W / 2 + 0.15, 2.0), (L / 2 + 0.01, W / 2 - 0.15, 2.8), "glass")
        b.box((-L / 2, -W / 2, 0.9), (L / 2 - 2.2, W / 2, 3.4), rng.choice(["steel", "paint_blue", "concrete"]))
        wheels = [(x, s * (W / 2 - 0.15)) for x in (-L / 2 + 1.0, -L / 2 + 2.3, L / 2 - 1.2) for s in (-1, 1)]
        wr = 0.5
    else:
        raise ValueError("kind must be car or truck")
    for x, y in wheels:
        b.cylinder((x, y, wr), wr, 0.3, "rubber", axis="Y", segments=16)
    return b, {"kind": kind, "length": L, "width": W, "color": paint, "wheels": len(wheels)}


def gen_environment_prop(rng, p):
    kind = p.get("kind", rng.choice(["crate", "barrel", "pallet", "rock"]))
    b = Builder()
    if kind == "crate":
        s = float(p.get("size", rng.uniform(0.6, 1.2)))
        b.box((-s / 2, -s / 2, 0), (s / 2, s / 2, s), "wood")
        for z in (0, s - 0.06):
            b.box((-s / 2 - 0.01, -s / 2 - 0.01, z), (s / 2 + 0.01, s / 2 + 0.01, z + 0.06), "wood")
        info = {"size": round(s, 3)}
    elif kind == "barrel":
        b.cylinder((0, 0, 0.44), 0.3, 0.88, rng.choice(["paint_blue", "paint_red", "rust"]), segments=16)
        for z in (0.2, 0.68):
            b.cylinder((0, 0, z), 0.31, 0.04, "steel", segments=16)
        info = {}
    elif kind == "pallet":
        for i in range(5):
            y = -0.5 + i * 0.235
            b.box((-0.6, y, 0.11), (0.6, y + 0.1, 0.13), "wood")
        for x in (-0.55, 0, 0.55):
            b.box((x - 0.05, -0.5, 0), (x + 0.05, 0.5, 0.11), "wood")
        info = {}
    elif kind == "rock":
        s = float(p.get("size", rng.uniform(0.5, 2.0)))
        res = bmesh.ops.create_icosphere(b.bm, subdivisions=2, radius=s / 2)
        for v in res["verts"]:
            v.co *= rng.uniform(0.75, 1.15)
            v.co.z = max(v.co.z * 0.7, -s * 0.1) + s * 0.25
        mi = b._mi("concrete")
        for f in {f for v in res["verts"] for f in v.link_faces}:
            f.material_index = mi
        info = {"size": round(s, 3)}
    else:
        raise ValueError("kind must be crate, barrel, pallet or rock")
    return b, {"kind": kind, **info}


GENERATORS = {
    "modular_building": gen_modular_building,
    "industrial_facility": gen_industrial_facility,
    "road": gen_road,
    "fence": gen_fence,
    "street_furniture": gen_street_furniture,
    "shipping_container": gen_shipping_container,
    "simple_vehicle": gen_simple_vehicle,
    "environment_prop": gen_environment_prop,
}


def op_procgen(args):
    gen = args.get("generator")
    if gen not in GENERATORS:
        raise ValueError(f"unknown generator {gen}; available: {', '.join(sorted(GENERATORS))}")
    seed = int(args.get("seed", 0))
    rng = random.Random(f"{gen}:{seed}")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    builder, info = GENERATORS[gen](rng, args.get("params") or {})
    name = args.get("name") or f"{gen}_{seed}"
    col = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(col)
    obj = builder.finish(name, col)
    obj["kie_generator"] = gen
    obj["kie_seed"] = seed
    me = obj.data
    out = {
        "generator": gen,
        "seed": seed,
        "object": obj.name,
        "resolved_params": info,
        "verts": len(me.vertices),
        "tris": sum(len(p.vertices) - 2 for p in me.polygons),
        "materials": [m.name for m in me.materials],
        "dimensions": [round(c, 4) for c in obj.dimensions],
    }
    if args.get("save_blend"):
        bpy.ops.wm.save_as_mainfile(filepath=args["save_blend"])
        out["blend"] = args["save_blend"]
    if args.get("target"):
        from kie_assets import atomic_export  # noqa: E402  (same folder, on sys.path)

        out["export"] = atomic_export(args["target"], args.get("format", "GLB"), None, True, False, args.get("tmp_root"))
    return out


def op_procgen_list(_args):
    return {"generators": sorted(GENERATORS)}
