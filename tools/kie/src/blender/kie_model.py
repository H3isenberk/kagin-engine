# KIE Model Studio: builds a checked recipe (src/model/recipe.mjs) part by part, measures what came
# out, and renders it. Runs INSIDE a separate Blender process. A recipe is data: nothing from it is
# ever executed. The same recipe gives the same mesh.
#
# Checks are geometric, not a matter of taste: every part must touch the rest of the model, the
# model must stand on the ground, faces of different materials must not lie in each other, and the
# size and triangle count must fit. Floating parts are the main fault of AI-built models.
import math
import os
import shutil
import tempfile

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector
from mathutils.bvhtree import BVHTree

TOUCH = 0.003  # metres: parts closer than this count as touching
SIDE = {"center": (0, 0, 0), "top": (0, 0, 1), "bottom": (0, 0, -1), "left": (-1, 0, 0), "right": (1, 0, 0), "front": (0, -1, 0), "back": (0, 1, 0)}


def _r(v, n=3):
    return [round(float(c), n) + 0.0 for c in v]


# ---------------------------------------------------------------------------------------------
# Shapes: each is a closed bmesh centred on its own bounds.


def _faces(bm, verts, faces):
    vs = [bm.verts.new(v) for v in verts]
    for f in faces:
        bm.faces.new([vs[i] for i in f])


def _lathe(bm, profile, seg):
    rings = []
    for r, z in profile:
        if r <= 1e-6:
            rings.append([bm.verts.new((0, 0, z))])
        else:
            rings.append([bm.verts.new((r * math.cos(2 * math.pi * i / seg), r * math.sin(2 * math.pi * i / seg), z)) for i in range(seg)])
    for a, b in zip(rings, rings[1:]):
        for i in range(seg):
            j = (i + 1) % seg
            q = [a[i % len(a)], a[j % len(a)], b[j % len(b)], b[i % len(b)]]
            q = [v for k, v in enumerate(q) if v not in q[:k]]
            if len(q) >= 3:
                bm.faces.new(q)
    for ring in (rings[0], rings[-1]):
        if len(ring) > 2:
            bm.faces.new(ring)


def _shape(s):
    bm = bmesh.new()
    k = s["shape"]
    seg = int(s.get("segments") or 16)
    if k in ("box", "wedge", "gable"):
        x, y, z = (c / 2 for c in s["size"])
        if k == "box":
            v = [(-x, -y, -z), (x, -y, -z), (x, y, -z), (-x, y, -z), (-x, -y, z), (x, -y, z), (x, y, z), (-x, y, z)]
            f = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
        elif k == "wedge":
            v = [(-x, -y, -z), (x, -y, -z), (x, y, -z), (-x, y, -z), (x, y, z), (-x, y, z)]
            f = [(0, 3, 2, 1), (0, 1, 4, 5), (2, 3, 5, 4), (1, 2, 4), (0, 5, 3)]
        else:
            v = [(-x, -y, -z), (x, -y, -z), (x, y, -z), (-x, y, -z), (-x, 0, z), (x, 0, z)]
            f = [(0, 3, 2, 1), (0, 1, 5, 4), (2, 3, 4, 5), (1, 2, 5), (3, 0, 4)]
        _faces(bm, v, f)
    elif k in ("cylinder", "cone"):
        r, t = s["radius"], s.get("top_radius", s["radius"] if k == "cylinder" else 0)
        _lathe(bm, [(r, 0), (t, s["height"])], seg)
    elif k == "tube":
        r, i, h = s["radius"], s["radius"] - s["thickness"], s["height"]
        rings = [[bm.verts.new((q * math.cos(2 * math.pi * n / seg), q * math.sin(2 * math.pi * n / seg), z)) for n in range(seg)] for q, z in ((r, 0), (r, h), (i, h), (i, 0))]
        for a, b in zip(rings, rings[1:] + rings[:1]):
            for n in range(seg):
                m = (n + 1) % seg
                bm.faces.new((a[n], a[m], b[m], b[n]))
    elif k in ("sphere", "dome"):
        r, rows = s["radius"], max(3, seg // 2 if k == "sphere" else seg // 4)
        a0 = -math.pi / 2 if k == "sphere" else 0
        _lathe(bm, [(r * math.cos(a0 + (math.pi / 2 - a0) * n / rows) if n < rows and (n or k == "dome") else 0, r * math.sin(a0 + (math.pi / 2 - a0) * n / rows)) for n in range(rows + 1)], seg)
    elif k == "lathe":
        _lathe(bm, s["points"], seg)
    elif k == "extrude":
        d, pts = s["depth"] / 2, s["points"]
        a = [bm.verts.new((x, -d, z)) for x, z in pts]
        b = [bm.verts.new((x, d, z)) for x, z in pts]
        n = len(pts)
        bm.faces.new(a)
        bm.faces.new(b)
        for i in range(n):
            bm.faces.new((a[i], a[(i + 1) % n], b[(i + 1) % n], b[i]))
    else:
        raise ValueError(f"unknown shape {k}")
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    lo, hi = _bounds([v.co for v in bm.verts])
    bmesh.ops.translate(bm, verts=bm.verts, vec=-(lo + hi) / 2)
    return bm


def _bounds(points):
    pts = list(points)
    return Vector([min(p[i] for p in pts) for i in range(3)]), Vector([max(p[i] for p in pts) for i in range(3)])


def _euler(deg):
    return Euler([math.radians(a) for a in deg], "XYZ").to_matrix().to_4x4()


def _temp_object(bm, name):
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    return o


def _cut(bm, cuts, pid, notes):
    """Subtract the cut shapes (centres are relative to the part's centre)."""
    obj = _temp_object(bm, "kie_cut_base")
    tools = []
    for c in cuts:
        t = _temp_object(_shape(c), "kie_cut_tool")
        t.matrix_world = Matrix.Translation(Vector(c["at"])) @ _euler(c["rotate"])
        m = obj.modifiers.new("cut", "BOOLEAN")
        m.operation, m.solver, m.object = "DIFFERENCE", "EXACT", t
        tools.append(t)
    bpy.context.view_layer.update()
    before = len(obj.data.polygons)
    ev = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
    me = bpy.data.meshes.new_from_object(ev)
    out = bmesh.new()
    out.from_mesh(me)
    if not out.faces:
        raise ValueError(f"part {pid}: the cuts remove the whole part")
    if len(out.faces) == before:
        notes.append({"severity": "warning", "kind": "cut-missed", "part": pid, "message": "the cuts change nothing: they do not reach the part (cut positions are measured from the part's centre)"})
    for o in [obj, *tools]:
        d = o.data
        bpy.data.objects.remove(o)
        bpy.data.meshes.remove(d)
    bpy.data.meshes.remove(me)
    return out


def _bevel(bm, width):
    lo, hi = _bounds([v.co for v in bm.verts])
    w = min(width, 0.3 * min(hi - lo))
    edges = [e for e in bm.edges if len(e.link_faces) == 2 and e.calc_face_angle(0) > math.radians(40)]
    if edges and w > 1e-5:
        bmesh.ops.bevel(bm, geom=edges, offset=w, segments=1, affect="EDGES", clamp_overlap=True)


# ---------------------------------------------------------------------------------------------
# Placement


class Instance:
    """One placed copy of a part: world-space vertices and polygons."""

    def __init__(self, part, index, verts, polys):
        self.part, self.index, self.verts, self.polys = part, index, verts, polys
        self.lo, self.hi = _bounds(verts)
        self._tree = None

    @property
    def name(self):
        return self.part["id"] if self.index == 0 else f"{self.part['id']}#{self.index + 1}"

    @property
    def tree(self):
        if self._tree is None:
            self._tree = BVHTree.FromPolygons(self.verts, self.polys)
        return self._tree

    def grown(self, d):
        """A copy whose faces are pushed outwards by d, so that touching parts intersect."""
        bm = _bm(self.verts, self.polys)
        bm.normal_update()
        pts = [v.co + v.normal * d * min(v.calc_shell_factor(), 4.0) for v in bm.verts]
        bm.free()
        return BVHTree.FromPolygons(pts, self.polys)


def _bm(verts, polys):
    bm = bmesh.new()
    vs = [bm.verts.new(v) for v in verts]
    for p in polys:
        try:
            bm.faces.new([vs[i] for i in p])
        except ValueError:
            pass
    return bm


def _anchor(lo, hi, sides):
    d = Vector((0, 0, 0))
    for s in sides:
        d += Vector(SIDE[s])
    c, h = (lo + hi) / 2, (hi - lo) / 2
    return Vector([c[i] + d[i] * h[i] for i in range(3)])


def _point(p, placed):
    if "xyz" in p:
        return Vector(p["xyz"])
    i = placed[p["part"]]
    out = sum((Vector(SIDE[s]) for s in p["side"]), Vector())
    return _anchor(i.lo, i.hi, p["side"]) + Vector(p["offset"]) - out * p.get("sink", 0)


def _instances(part, placed, notes):
    if part["shape"] == "beam":
        a, b = _point(part["from"], placed), _point(part["to"], placed)
        d = b - a
        if d.length < 1e-4:
            raise ValueError(f"part {part['id']}: the beam's two ends are the same point {_r(a)}")
        w, t = part["width"], part.get("depth", part["width"])
        bm = _shape({"shape": "cylinder", "radius": w / 2, "height": d.length, "segments": 10} if part.get("round") else {"shape": "box", "size": [w, t, d.length]})
        up = d.normalized()
        ref = Vector((0, 0, 1)) if abs(up.z) < 0.99 else Vector((0, 1, 0))
        x = ref.cross(up).normalized()
        y = up.cross(x)
        place = Matrix.Translation((a + b) / 2) @ Matrix((x, y, up)).transposed().to_4x4()
    else:
        bm = _shape(part)
        place = None
    if part["cut"]:
        bm = _cut(bm, part["cut"], part["id"], notes)
    if part["bevel"]:
        _bevel(bm, part["bevel"])
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.verts.index_update()
    local = [v.co.copy() for v in bm.verts]
    polys = [tuple(v.index for v in f.verts) for f in bm.faces]
    bm.free()
    if place is None:
        rot = _euler(part["rotate"])
        lo, hi = _bounds([rot @ v for v in local])
        goal = _point(part["on"], placed) if part.get("on") else Vector(part["at"])
        place = Matrix.Translation(goal - _anchor(lo, hi, part["anchor"])) @ rot
    copies = [place]
    if part.get("repeat"):
        n, st = part["repeat"]["count"], part["repeat"]["step"]
        if part["repeat"]["line"]:
            copies = [Matrix.Translation(Vector(st) * i) @ place for i in range(n[0])]
        else:
            copies = [Matrix.Translation((st[0] * i, st[1] * j, st[2] * k)) @ place for i in range(n[0]) for j in range(n[1]) for k in range(n[2])]
    elif part.get("around"):
        c = Vector(part["around"]["center"])
        n = part["around"]["count"]
        copies = [Matrix.Translation(c) @ Matrix.Rotation(2 * math.pi * i / n, 4, "Z") @ Matrix.Translation(-c) @ place for i in range(n)]
    for axis in part["mirror"]:
        m = Matrix.Scale(-1, 4, Vector((1, 0, 0)) if axis == "x" else Vector((0, 1, 0)))
        copies += [m @ c for c in copies]
    out = []
    for i, m in enumerate(copies):
        flip = m.to_3x3().determinant() < 0
        out.append(Instance(part, i, [m @ v for v in local], [tuple(reversed(p)) if flip else p for p in polys]))
    return out


# ---------------------------------------------------------------------------------------------
# Checks


def _inside(tree, p):
    """Is p inside a closed mesh? Majority of three rays, so one grazing hit cannot decide."""
    votes = 0
    for d in (Vector((0.577, 0.211, 0.789)), Vector((-0.31, 0.93, 0.19)), Vector((0.12, -0.27, -0.95))):
        n, o = 0, p.copy()
        while n < 200:
            hit, _, _, dist = tree.ray_cast(o, d)
            if hit is None:
                break
            n += 1
            o = hit + d * 1e-5
        votes += n % 2
    return votes >= 2


def _samples(inst):
    for v in inst.verts:
        yield v
    for p in inst.polys:
        q = [inst.verts[i] for i in p]
        yield sum(q, Vector()) / len(q)
        for a, b in zip(q, q[1:] + q[:1]):
            yield (a + b) / 2


def _gap(a, b):
    """Shortest way from a to b: (distance, vector). Starts at sampled points, then walks back and
    forth between the two surfaces, which converges to the exact distance for convex parts."""
    starts = []
    for x, y, s in ((a, b, 1), (b, a, -1)):
        for p in _samples(x):
            hit, _, _, d = y.tree.find_nearest(p)
            if hit is not None:
                starts.append((d, p.copy() if s == 1 else hit))
    starts.sort(key=lambda t: t[0])
    best = (math.inf, Vector())
    for d, p in starts[:6]:
        for _ in range(60):
            q = b.tree.find_nearest(p)[0]
            n = a.tree.find_nearest(q)[0]
            if (n - p).length < 1e-6:
                break
            p = n
        q = b.tree.find_nearest(p)[0]
        if (q - p).length < best[0]:
            best = ((q - p).length, q - p)
    return best


def _plane_faces(inst):
    for p in inst.polys:
        q = [inst.verts[i] for i in p]
        n = Vector()
        for i in range(len(q)):
            a, b = q[i], q[(i + 1) % len(q)]
            n += Vector(((a.y - b.y) * (a.z + b.z), (a.z - b.z) * (a.x + b.x), (a.x - b.x) * (a.y + b.y)))
        if n.length > 2e-5:
            n.normalize()
            yield n, n.dot(q[0]), q


def _clip_area(p, q):
    """Overlap area of two polygons in 2D; q must be convex (others are skipped by the caller)."""
    def area(a):
        return sum(a[i][0] * a[(i + 1) % len(a)][1] - a[(i + 1) % len(a)][0] * a[i][1] for i in range(len(a))) / 2

    if area(q) < 0:
        q = q[::-1]
    for i in range(len(q)):
        a, b = q[i], q[(i + 1) % len(q)]
        def side(c):
            return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        out = []
        for j in range(len(p)):
            c, d = p[j], p[(j + 1) % len(p)]
            sc, sd = side(c), side(d)
            if sc >= 0:
                out.append(c)
            if (sc > 0 > sd) or (sc < 0 < sd):
                t = sc / (sc - sd)
                out.append((c[0] + t * (d[0] - c[0]), c[1] + t * (d[1] - c[1])))
        p = out
        if len(p) < 3:
            return 0.0
    return abs(area(p))


def _convex(q):
    s = 0
    for i in range(len(q)):
        a, b, c = q[i], q[(i + 1) % len(q)], q[(i + 2) % len(q)]
        z = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
        if abs(z) > 1e-9:
            if s and (z > 0) != (s > 0):
                return False
            s = z
    return True


def _flicker(a, b, fa, fb):
    total = 0.0
    for na, da, qa in fa:
        for nb, db, qb in fb:
            if na.dot(nb) < 0.9999 or abs(da - db) > 2e-4:
                continue
            k = max(range(3), key=lambda i: abs(na[i]))
            u, v = [i for i in range(3) if i != k]
            pa, pb = [(p[u], p[v]) for p in qa], [(p[u], p[v]) for p in qb]
            if _convex(pb):
                total += _clip_area(pa, pb) / abs(na[k])
            elif _convex(pa):
                total += _clip_area(pb, pa) / abs(na[k])
    return total


def check(insts, spec, notes):
    """Returns the problems and the set of instance numbers to highlight."""
    out, mark = list(notes), set()
    n = len(insts)
    parent = list(range(n))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    order = sorted(range(n), key=lambda i: insts[i].lo.x)
    grown, planes, buried, flicker = {}, {}, [], {}
    for x, i in enumerate(order):
        a = insts[i]
        for j in order[x + 1:]:
            b = insts[j]
            if b.lo.x > a.hi.x + TOUCH:
                break
            if any(a.lo[k] > b.hi[k] + TOUCH or b.lo[k] > a.hi[k] + TOUCH for k in (1, 2)):
                continue
            if i not in grown:
                grown[i] = a.grown(TOUCH)
            touch = bool(grown[i].overlap(b.tree))
            if not touch:
                for p, q in ((i, j), (j, i)):  # one completely inside the other: no surfaces meet
                    if all(insts[p].lo[k] >= insts[q].lo[k] for k in range(3)) and all(insts[p].hi[k] <= insts[q].hi[k] for k in range(3)) and _inside(insts[q].tree, insts[p].verts[0]):
                        touch = True
                        # Hidden only if it stays below the surface everywhere; flush faces are visible.
                        if all(insts[q].tree.find_nearest(v)[3] > TOUCH for v in insts[p].verts):
                            buried.append((p, q))
                        break
            if touch:
                parent[find(i)] = find(j)
                if a.part["material"] != b.part["material"]:
                    for k in (i, j):
                        if k not in planes:
                            planes[k] = list(_plane_faces(insts[k]))
                    s = _flicker(a, b, planes[i], planes[j])
                    if s > 1e-3:
                        key = tuple(sorted((a.part["id"], b.part["id"])))
                        flicker.setdefault(key, [0.0, 0, set()])
                        flicker[key][0] += s
                        flicker[key][1] += 1
                        flicker[key][2] |= {i, j}

    lo, hi = _bounds([c for i in insts for c in (i.lo, i.hi)])
    if spec["ground"]:
        if lo.z > TOUCH:
            out.append({"severity": "error", "kind": "above-ground", "message": f"the model hangs {lo.z:.3f} m above the ground; its lowest point must be z = 0", "fix": {"move_z": round(-lo.z, 4)}})
        elif lo.z < -TOUCH:
            low = sorted({i.part["id"] for i in insts if i.lo.z < -TOUCH})
            out.append({"severity": "error", "kind": "below-ground", "parts": low[:10], "message": f"the model reaches {-lo.z:.3f} m below the ground ({', '.join(low[:5])})", "fix": {"move_z": round(-lo.z, 4)}})
    groups = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(i)
    # The body of the model is the group that stands on the ground (the largest one if several do).
    def weight(g):
        return (min(insts[i].lo.z for i in g) <= lo.z + TOUCH, sum((insts[i].hi - insts[i].lo).length for i in g))

    body = max(groups.values(), key=weight)
    loose = {}
    for g in sorted(groups.values(), key=min):
        if g is body or all(insts[i].part["free"] for i in g):
            continue
        d, v, a, b = math.inf, None, None, None
        for i in g[:40]:
            for j in body:
                box = math.sqrt(sum(max(0.0, insts[j].lo[k] - insts[i].hi[k], insts[i].lo[k] - insts[j].hi[k]) ** 2 for k in range(3)))
                if box < d:
                    s, w = _gap(insts[i], insts[j])
                    if s < d:
                        d, v, a, b = s, w, insts[i], insts[j]
        mark |= set(g)
        stands = spec["ground"] and min(insts[i].lo.z for i in g) <= lo.z + TOUCH
        key = (a.part["id"], b.part["id"])
        if key not in loose or d < loose[key]["gap_m"] - 1e-3:
            loose[key] = {"severity": "warning" if stands else "error", "kind": "separate" if stands else "floating", "part": a.name, "nearest": b.name, "gap_m": round(d, 4), "fix": {"move": _r(v)}, "copies": loose.get(key, {}).get("copies", 0)}
        loose[key]["copies"] += 1
        loose[key]["with"] = sorted({insts[i].part["id"] for i in g} - {a.part["id"]})[:10]
    for p in loose.values():
        more = f" and {p['copies'] - 1} more like it" if p["copies"] > 1 else ""
        p["message"] = f"{p['part']}{more} {'stands on the ground by itself' if p['kind'] == 'separate' else 'does not touch the model'}: {p['gap_m']} m from {p['nearest']}; moving it by {p['fix']['move']} closes the gap"
        if not p["with"]:
            del p["with"]
        out.append(p)
    for (a, b), (s, c, who) in sorted(flicker.items(), key=lambda kv: -kv[1][0])[:20]:
        mark |= who
        out.append({"severity": "warning", "kind": "flicker", "parts": [a, b], "area_m2": round(s, 3), "message": f"{a} and {b} have faces in the same place ({s:.3f} m2 in {c} pair(s)): they will flicker. Move or resize one by 0.01 m"})
    seen = set()
    for p, q in buried:
        key = (insts[p].part["id"], insts[q].part["id"])
        if key not in seen and key[0] != key[1]:
            seen.add(key)
            out.append({"severity": "info", "kind": "hidden", "parts": list(key), "message": f"{insts[p].name} is completely inside {insts[q].name}: nobody sees it, but it costs triangles"})
    size = hi - lo
    if spec.get("size"):
        for k, ax in enumerate("xyz"):
            want = spec["size"][k]
            if abs(size[k] - want) > 0.05 * want:
                out.append({"severity": "error", "kind": "size", "axis": ax, "message": f"size along {ax} is {size[k]:.3f} m, wanted {want:.3f} m", "fix": {"factor": round(want / max(size[k], 1e-6), 4)}})
    rank = {"error": 0, "warning": 1, "info": 2}
    out.sort(key=lambda p: rank[p["severity"]])
    return out, mark, lo, hi, len(groups)


# ---------------------------------------------------------------------------------------------
# Mesh, materials


def _linear(c):
    c = int(c, 16) / 255
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _material(name, m):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    p = mat.node_tree.nodes.get("Principled BSDF")
    col = (_linear(m["color"][1:3]), _linear(m["color"][3:5]), _linear(m["color"][5:7]), 1)
    p.inputs["Base Color"].default_value = col
    p.inputs["Roughness"].default_value = m["roughness"]
    p.inputs["Metallic"].default_value = m["metallic"]
    if m["emission"]:
        p.inputs["Emission Color"].default_value = col
        p.inputs["Emission Strength"].default_value = m["emission"]
    mat.diffuse_color = col
    return mat


def _object(name, insts, slots, smooth=True):
    """One mesh for all copies, one slot per material, UVs at one unit per metre."""
    verts, polys, mi, sm = [], [], [], []
    for i in insts:
        base = len(verts)
        verts += i.verts
        polys += [tuple(base + k for k in p) for p in i.polys]
        mi += [slots.index(i.part["material"]) if slots else 0] * len(i.polys)
        sm += [bool(smooth and i.part["smooth"])] * len(i.polys)
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(v) for v in verts], [], polys)
    me.polygons.foreach_set("material_index", mi)
    me.polygons.foreach_set("use_smooth", sm)
    uv = me.uv_layers.new(name="UVMap")
    for p in me.polygons:
        a = max(range(3), key=lambda k: abs(p.normal[k]))
        u, v = [(1, 2), (0, 2), (0, 1)][a]
        for li in p.loop_indices:
            c = me.vertices[me.loops[li].vertex_index].co
            uv.data[li].uv = (c[u], c[v])
    if any(sm):
        if hasattr(me, "set_sharp_from_angle"):
            me.set_sharp_from_angle(angle=math.radians(40))
        elif hasattr(me, "use_auto_smooth"):
            me.use_auto_smooth, me.auto_smooth_angle = True, math.radians(40)
    me.validate()
    me.update()
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    return o


# ---------------------------------------------------------------------------------------------
# The eye: one image with four views (and two that point at the problems)

VIEWS = [("front right", (0.75, -1.0, 0.62)), ("back left", (-0.75, 1.0, 0.62)), ("front", (0.0, -1.0, 0.0)), ("above", (0.0, -0.001, 1.0))]


def _engine(scene):
    names = [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items]
    # EEVEE needs a graphics context, which a Linux machine without a display does not have.
    if not (os.name == "posix" and os.uname().sysname == "Linux" and not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))):
        for e in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
            if e in names:
                scene.render.engine = e
                return e
    scene.render.engine = "CYCLES"
    scene.cycles.device, scene.cycles.samples, scene.cycles.use_denoising = "CPU", 16, False
    return "CYCLES"


def _plain(name, rgb, strength=0.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    p = m.node_tree.nodes.get("Principled BSDF")
    p.inputs["Base Color"].default_value = (*rgb, 1)
    p.inputs["Roughness"].default_value = 1.0
    if strength:
        p.inputs["Emission Color"].default_value = (*rgb, 1)
        p.inputs["Emission Strength"].default_value = strength
    return m


def render_sheet(objs, lo, hi, path, cell=448, marked=None, tmp=None):
    """objs: the model. marked: an object holding only the parts with problems, or None."""
    import numpy as np

    sc = bpy.context.scene
    engine = _engine(sc)
    sc.render.resolution_x = sc.render.resolution_y = cell
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = "PNG"
    sc.render.film_transparent = False
    sc.view_settings.view_transform = "Standard"
    world = bpy.data.worlds.new("kie_eye")
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = (0.62, 0.66, 0.72, 1)
    bg.inputs["Strength"].default_value = 0.75
    sc.world = world
    made = []

    def add(name, data):
        o = bpy.data.objects.new(name, data)
        sc.collection.objects.link(o)
        made.append(o)
        return o

    for rot, e in (((0.75, 0.15, 0.55), 2.6), ((1.0, -0.2, 3.6), 0.9)):
        l = bpy.data.lights.new("kie_sun", "SUN")
        l.energy, l.angle = e, 0.05
        add("kie_sun", l).rotation_euler = rot
    size = hi - lo
    span = max(size.length, 0.05)
    c = (lo + hi) / 2
    # A person, 1.75 m tall, for scale.
    figure = None
    if 0.4 < max(size) < 60:
        bm = bmesh.new()
        _lathe(bm, [(0, 0), (0.16, 0.02), (0.2, 0.9), (0.24, 1.35), (0.1, 1.5), (0.12, 1.62), (0, 1.75)], 12)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        figure = _temp_object(bm, "kie_person")
        figure.data.materials.append(_plain("kie_person", (0.05, 0.22, 0.55)))
        figure.location = (hi.x + 0.45, lo.y, lo.z)
        made.append(figure)
    g = span * 6
    me = bpy.data.meshes.new("kie_ground")
    me.from_pydata([(c.x - g, c.y - g, lo.z - 0.002), (c.x + g, c.y - g, lo.z - 0.002), (c.x + g, c.y + g, lo.z - 0.002), (c.x - g, c.y + g, lo.z - 0.002)], [], [(0, 1, 2, 3)])
    me.materials.append(_plain("kie_ground", (0.33, 0.34, 0.33)))
    add("kie_ground", me)
    cam = bpy.data.cameras.new("kie_cam")
    cam.type, cam.clip_end = "ORTHO", span * 20
    eye = add("kie_cam", cam)
    sc.camera = eye
    tmp = tempfile.mkdtemp(prefix="kie-look-", dir=tmp or os.path.dirname(path))  # two looks at once must not share files
    pts = [Vector((x, y, z)) for x in (lo.x, hi.x) for y in (lo.y, hi.y) for z in (lo.z, hi.z)]
    if figure:
        pts += [Vector((hi.x + 0.7, lo.y, lo.z)), Vector((hi.x + 0.45, lo.y, lo.z + 1.75))]

    def shot(direction, name):
        d = Vector(direction).normalized()
        q = d.to_track_quat("Z", "Y")
        inv = q.to_matrix().inverted()
        a, b = _bounds([inv @ p for p in pts])
        mid = q.to_matrix() @ ((a + b) / 2)
        eye.rotation_mode = "QUATERNION"
        eye.rotation_quaternion = q
        eye.location = mid + d * span * 4
        cam.ortho_scale = max(b.x - a.x, b.y - a.y, 0.05) * 1.12
        f = os.path.join(tmp, f"kie_view_{name}.png")
        sc.render.filepath = f
        bpy.ops.render.render(write_still=True)
        im = bpy.data.images.load(f)
        im.colorspace_settings.name = "Non-Color"
        px = np.empty(cell * cell * 4, dtype=np.float32)
        im.pixels.foreach_get(px)
        bpy.data.images.remove(im)
        return px.reshape(cell, cell, 4)

    cells = [shot(d, str(i)) for i, (_, d) in enumerate(VIEWS)]
    names = [v for v, _ in VIEWS]
    if marked is not None:
        grey = _plain("kie_grey", (0.5, 0.5, 0.5))
        red = _plain("kie_red", (0.9, 0.02, 0.01), 0.6)
        for o in objs:
            for s in range(len(o.data.materials)):
                o.data.materials[s] = grey
        marked.data.materials.clear()
        marked.data.materials.append(red)
        for p in marked.data.polygons:
            p.material_index = 0
        marked.hide_render = False
        cells += [shot(VIEWS[0][1], "p0"), shot(VIEWS[1][1], "p1")]
        names += ["problems in red, front right", "problems in red, back left"]
    cols = len(cells) // 2
    gap = 6
    sheet = np.ones((cell * 2 + gap, cell * cols + gap * (cols - 1), 4), dtype=np.float32)
    grid = [(0, 0), (0, 1), (1, 0), (1, 1), (0, 2), (1, 2)]
    for (r, k), px in zip(grid, cells):
        y = (cell + gap) if r == 0 else 0  # Blender images start at the bottom row
        sheet[y:y + cell, k * (cell + gap):k * (cell + gap) + cell] = px
    out = bpy.data.images.new("kie_sheet", sheet.shape[1], sheet.shape[0], alpha=False)
    out.colorspace_settings.name = "Non-Color"
    out.pixels.foreach_set(sheet.ravel())
    # JPEG: about a tenth of the size, and an agent is sent this picture after every change.
    out.filepath_raw, out.file_format = path, "JPEG"
    try:
        out.save(quality=90)
    except TypeError:  # older Blender: the quality comes from its default
        out.save()
    bpy.data.images.remove(out)
    shutil.rmtree(tmp, ignore_errors=True)
    for o in made:
        bpy.data.objects.remove(o)
    layout = {"columns": cols, "rows": 2, "order": "row by row, left to right", "views": [names[grid.index((r, k))] for r in range(2) for k in range(cols)]}
    return {"image": path, "engine": engine, "layout": layout, "person_for_scale": figure is not None}


# ---------------------------------------------------------------------------------------------
# Ops


def op_model(args):
    """Build, check, render; export only when asked and only if there is no error (or allow_problems)."""
    spec = args["recipe"]
    bpy.ops.wm.read_factory_settings(use_empty=True)
    notes, placed, insts, per_part = [], {}, [], []
    for p in spec["parts"]:
        made = _instances(p, placed, notes)
        placed[p["id"]] = made[0]
        insts += made
        lo, hi = _bounds([c for i in made for c in (i.lo, i.hi)])
        per_part.append({"id": p["id"], "copies": len(made), "tris": sum(len(q) - 2 for i in made for q in i.polys), "from": _r(lo), "to": _r(hi)})
    problems, mark, lo, hi, groups = check(insts, spec, notes)
    slots = list(spec["materials"])
    obj = _object(spec["name"], insts, slots)
    for s in slots:
        obj.data.materials.append(_material(s, spec["materials"][s]))
    tris = sum(len(p.vertices) - 2 for p in obj.data.polygons)
    if spec.get("max_tris") and tris > spec["max_tris"]:
        heavy = sorted(per_part, key=lambda p: -p["tris"])[:3]
        problems.insert(0, {"severity": "error", "kind": "triangles", "message": f"{tris} triangles, the limit is {spec['max_tris']}. Heaviest parts: {', '.join(p['id'] + ' ' + str(p['tris']) for p in heavy)}"})
    obj["kie_recipe"] = args.get("recipe_hash", "")
    errors = sum(1 for p in problems if p["severity"] == "error")
    out = {"name": spec["name"], "size_m": _r(hi - lo), "tris": tris, "parts": len(per_part), "copies": len(insts), "connected_groups": groups, "materials": slots, "errors": errors, "warnings": sum(1 for p in problems if p["severity"] == "warning"), "problems": problems[:60], "part_table": per_part}
    blocked = errors and not args.get("allow_problems")
    if args.get("save_blend") and not blocked:
        bpy.ops.wm.save_as_mainfile(filepath=args["save_blend"], copy=True)
        out["blend"] = args["save_blend"]
    if args.get("target") and not blocked:
        from kie_assets import atomic_export  # noqa: E402  (same folder, on sys.path)

        out["export"] = atomic_export(args["target"], args.get("format", "GLB"), [obj.name], True, False, args.get("tmp_root"))
    if (args.get("target") or args.get("save_blend")) and blocked:
        out["not_exported"] = f"{errors} error(s): nothing was written"
    if args.get("sheet"):
        marked = None
        if mark:
            marked = _object("kie_marked", [insts[i] for i in sorted(mark)], None, smooth=False)
            for v in marked.data.vertices:
                v.co += v.normal * 0.004
            marked.data.materials.append(_plain("kie_hidden", (1, 0, 0)))
            marked.hide_render = True
        out["look"] = render_sheet([obj], lo, hi, args["sheet"], int(args.get("cell", 448)), marked, args.get("tmp_root"))
    return out


def op_look(args):
    """The same four views of an existing .blend (already open) or .glb/.gltf. Never saves."""
    if args.get("gltf"):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=args["gltf"])
    sc = bpy.context.scene
    want = set(args.get("objects") or [])
    objs = [o for o in sc.objects if o.type in {"MESH", "CURVE", "SURFACE", "FONT", "META"} and not o.hide_render and (not want or o.name in want) and "colonly" not in o.name]
    if not objs:
        raise ValueError("nothing to look at: no visible mesh" + (f" among {', '.join(sorted(want))}" if want else ""))
    for o in sc.objects:
        if o not in objs:
            o.hide_render = True
    dg = bpy.context.evaluated_depsgraph_get()
    lo, hi = _bounds([o.matrix_world @ Vector(c) for o in objs for c in o.evaluated_get(dg).bound_box])
    out = {"objects": [o.name for o in objs][:50], "object_count": len(objs), "size_m": _r(hi - lo), "lowest_z": round(lo.z, 3)}
    out["look"] = render_sheet(objs, lo, hi, args["sheet"], int(args.get("cell", 448)), None, args.get("tmp_root"))
    return out
