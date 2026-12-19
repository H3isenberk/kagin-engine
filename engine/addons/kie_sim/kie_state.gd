extends RefCounted
## KIE automatic state: saves and restores a running simulation without any save code in the game.
## It walks the script variables of the given objects and everything they reach (objects, nodes and
## their children, arrays, dictionaries, random number generators) and returns plain data.
##
##   const KState := preload("res://addons/kie_sim/kie_state.gd")
##   var snap := KState.capture([sim])          # plain values only, safe for store_var
##   KState.restore([sim], snap)                # the same kind of world, e.g. freshly started
##   KState.diff(a, b)                          # readable paths of what differs
##
## Static variables of the project's classes are saved too (inner classes excepted).
## Not covered, because the engine does not expose it: running Tweens and awaits,
## the inner state of physics servers, native objects such as AStar. `warnings` names what it met;
## `kie connect --check` proves by replay whether anything that matters is missing.
##
## Encoding: an Array in the data is always a tagged value, everything else is a plain value.
##   ["A", items, type, class, script] array    ["D", [[key, value], ...]] dictionary
##   ["O", n] object number n                   ["R", path] resource file   ["N", path] other node
##   ["X"] something that cannot be saved (left as it is)

const MAX_OBJECTS := 500000
const SKIP_NODE := ["script", "name", "owner", "scene_file_path", "unique_name_in_owner", "process_thread_group", "editor_description", "physics_interpolation_mode", "auto_translate_mode"]


static func capture(roots: Array) -> Dictionary:
	return _Walk.new(roots).run()


static func state_hash(snap: Dictionary) -> String:
	var ctx := HashingContext.new()
	ctx.start(HashingContext.HASH_SHA256)
	ctx.update(var_to_bytes([snap["roots"], snap["objects"], snap.get("statics", {})]))
	return ctx.finish().hex_encode()


## Give every RandomNumberGenerator of the world a new stream (other luck, same world).
static func reseed(roots: Array, seed_value: int) -> int:
	var w := _Walk.new(roots)
	w.run()
	var n := 0
	for o in w.live:
		if o is RandomNumberGenerator:
			o.seed = hash("kie:%d:%d" % [seed_value, n])
			n += 1
	return n


static func script_vars(o: Object) -> Array:
	return _Props.script_vars(o)


class _Props:
	static var cache := {}   # script or class -> property names

	## The variables a game's script declares (also inherited ones), not the engine's properties.
	static func script_vars(o: Object) -> Array:
		var s: Script = o.get_script()
		var key = s if s else o.get_class()
		if not cache.has(key):
			var names := []
			for p in o.get_property_list():
				if p["usage"] & PROPERTY_USAGE_SCRIPT_VARIABLE:
					names.append(p["name"])
			cache[key] = names
		return cache[key]

	## Static variables by script: only the source names them; GDScript reads and writes them by name.
	static func statics(s: Script) -> Array:
		var key := "static:" + s.resource_path
		if not cache.has(key):
			var names := []
			for m in RegEx.create_from_string("(?m)^(?:@\\w+\\s+)*static\\s+var\\s+(\\w+)").search_all(s.source_code):
				names.append(m.get_string(1))
			cache[key] = names
		return cache[key]

	## The engine's own saved properties with plain values: position, text, visible...
	static func stored(o: Object) -> Array:
		var key := "stored:" + o.get_class()
		if not cache.has(key):
			var names := []
			for p in ClassDB.class_get_property_list(o.get_class()):
				if p["usage"] & PROPERTY_USAGE_STORAGE and not SKIP_NODE.has(p["name"]) and not p["type"] in [TYPE_NIL, TYPE_OBJECT, TYPE_ARRAY, TYPE_DICTIONARY, TYPE_CALLABLE, TYPE_SIGNAL, TYPE_RID, TYPE_NODE_PATH]:
					names.append(p["name"])
			cache[key] = names
		return cache[key]


class _Walk:
	var roots: Array
	var live: Array = []
	var recs: Array = []
	var index := {}
	var scripts := {}
	var warnings := {}

	func _init(r: Array) -> void:
		roots = r.filter(func(o): return o != null and is_instance_valid(o))

	func run() -> Dictionary:
		var out := []
		for r in roots:
			out.append(ref(r))
		var i := 0
		var statics := {}
		for pass_no in 2:  # statics can reach further objects, and objects further scripts
			while i < live.size():
				recs.append(record(live[i]))
				i += 1
				if i > MAX_OBJECTS:
					warnings["more than %d objects: the state is cut off" % MAX_OBJECTS] = true
					break
			for c in ProjectSettings.get_global_class_list():
				if c["language"] == &"GDScript" and ResourceLoader.has_cached(c["path"]):
					scripts[c["path"]] = load(c["path"])
			var paths := scripts.keys()
			paths.sort()
			for p in paths:
				if not statics.has(p) and not p.begins_with("res://addons/kie_sim/") and not p.begins_with("res://kie/"):
					var names := _Props.statics(scripts[p])
					if not names.is_empty():
						statics[p] = {}
						for n in names:
							statics[p][n] = enc(scripts[p].get(n))
		return {"v": 1, "roots": out, "objects": recs, "statics": statics, "warnings": warnings.keys()}

	func ref(o: Object) -> Array:
		var id := o.get_instance_id()
		if not index.has(id):
			index[id] = live.size()
			live.append(o)
		return ["O", index[id]]

	func inside(n: Node) -> bool:
		for r in roots:
			if r is Node and (r == n or r.is_ancestor_of(n)):
				return true
		return false

	func enc(v: Variant) -> Variant:
		match typeof(v):
			TYPE_OBJECT:
				if v == null or not is_instance_valid(v):
					return null
				if v is Script:
					return ["S", script_ref(v)]
				if v is Resource and v.resource_path != "":
					return ["R", v.resource_path]
				if v is Node and v.is_queued_for_deletion():
					return null  # gone at the end of this frame
				if v is Node and not inside(v):
					if v.is_inside_tree():
						return ["N", str(v.get_path())]
					warnings["a node outside the world is not saved: %s" % v.get_class()] = true
					return ["X"]
				return ref(v)
			TYPE_ARRAY:
				var items := []
				for x in v:
					items.append(enc(x))
				return ["A", items, v.get_typed_builtin(), v.get_typed_class_name(), script_ref(v.get_typed_script())] if v.is_typed() else ["A", items]
			TYPE_DICTIONARY:
				var pairs := []
				for k in v:
					pairs.append([enc(k), enc(v[k])])
				return ["D", pairs]
			TYPE_CALLABLE, TYPE_SIGNAL, TYPE_RID:
				return ["X"]
		return v

	## A script file, or [file, "Inner.Class"] for classes written inside another script.
	func script_ref(s) -> Variant:
		if s == null:
			return null
		if s.resource_path != "" and not s.resource_path.contains("::"):
			scripts[s.resource_path] = s
			return s.resource_path
		for path in scripts:
			var inner := _find(scripts[path], s, 0)
			if inner != "":
				return [path, inner]
		if s.resource_path != "":
			return s.resource_path
		warnings["a class could not be located, new objects of it cannot be created"] = true
		return null

	func _find(outer: Script, s: Script, depth: int) -> String:
		var c := outer.get_script_constant_map()
		for k in c:
			if c[k] is Script and c[k].resource_path.get_slice("::", 0) in ["", outer.resource_path]:
				if c[k] == s:
					return k
				if depth < 4:
					var deeper := _find(c[k], s, depth + 1)
					if deeper != "":
						return k + "." + deeper
		return ""

	func record(o: Object) -> Dictionary:
		if o is RandomNumberGenerator:
			return {"c": "RandomNumberGenerator", "rng": [o.seed, o.state]}
		var r := {"c": o.get_class(), "s": script_ref(o.get_script())}
		var p := {}
		if o is Node:
			for n in _Props.stored(o):
				p[n] = enc(o.get(n))
			# Names such as "@Node2D@17" are the engine's own numbering and cannot be given again.
			r["n"] = "@" if str(o.name).begins_with("@") else str(o.name)
			r["f"] = o.scene_file_path
			if o is Timer and not o.is_stopped():
				r["t"] = o.time_left
			elif o is AnimationPlayer and o.is_playing():
				warnings["a running AnimationPlayer is not restored: %s" % o.name] = true
			elif o is RigidBody2D or o is RigidBody3D:
				warnings["physics bodies (%s): the physics server's contacts are not saved" % o.get_class()] = true
			var kids := []
			for c in o.get_children():
				if not c.is_queued_for_deletion():
					kids.append(ref(c))
			r["k"] = kids
			r["g"] = o.get_groups().filter(func(x): return not str(x).begins_with("_")).map(func(x): return str(x))
		elif o is Resource:
			for n in _Props.stored(o):
				p[n] = enc(o.get(n))
		elif o.get_script() == null:
			warnings["the state inside %s is not saved" % o.get_class()] = true
		for n in _Props.script_vars(o):
			p[n] = enc(o.get(n))
		r["p"] = p
		return r


# -----------------------------------------------------------------------------------------------


## Put `snap` into the world that starts at `roots`. Objects that already exist are reused, missing
## ones are created, extra child nodes are removed. Returns what could not be restored.
static func restore(roots: Array, snap: Dictionary) -> Array:
	return _Fill.new(roots, snap).run()


class _Fill:
	var snap: Dictionary
	var recs: Array
	var live := {}
	var used := {}
	var queue: Array = []
	var problems := {}
	var files := {}  # resource path -> the resource the running world uses

	func _init(roots: Array, s: Dictionary) -> void:
		snap = s
		recs = s["objects"]
		for i in mini(roots.size(), s["roots"].size()):
			bind(s["roots"][i][1], roots[i])

	func bind(i: int, o: Object) -> void:
		live[i] = o
		if o:
			used[o.get_instance_id()] = true
			queue.append(i)

	func run() -> Array:
		var statics: Dictionary = snap.get("statics", {})
		for p in statics:
			for n in statics[p]:
				match_value(statics[p][n], load(p).get(n))
		while not queue.is_empty():
			var i: int = queue.pop_front()
			var o: Object = live[i]
			var r: Dictionary = recs[i]
			if r.has("k"):
				children(o, r)
			for p in r.get("p", {}):
				match_value(r["p"][p], o.get(p))
		# Twice: a setter may change another variable that was already restored.
		for pass_no in 2:
			for i in live:
				if live[i]:
					assign(live[i], recs[i])
		for p in statics:
			for n in statics[p]:
				var v = statics[p][n]
				if not (typeof(v) == TYPE_ARRAY and v[0] == "X"):
					load(p).set(n, dec(v))
		return problems.keys()

	func fits(o: Variant, r: Dictionary) -> bool:
		if typeof(o) != TYPE_OBJECT or not is_instance_valid(o) or used.has(o.get_instance_id()) or o.get_class() != r["c"]:
			return false
		return r.has("rng") or o.get_script() == script(r["s"])

	func match_value(v: Variant, cur: Variant) -> void:
		if typeof(v) != TYPE_ARRAY:
			return
		match v[0]:
			"R":
				if cur is Resource and cur.resource_path != "":
					files[cur.resource_path] = cur
			"O":
				if not live.has(v[1]):
					bind(v[1], cur if fits(cur, recs[v[1]]) else create(recs[v[1]]))
			"A":
				for i in v[1].size():
					match_value(v[1][i], cur[i] if typeof(cur) == TYPE_ARRAY and i < cur.size() else null)
			"D":
				for kv in v[1]:
					match_value(kv[0], null)
					var k = kv[0]
					match_value(kv[1], cur[k] if typeof(cur) == TYPE_DICTIONARY and typeof(k) != TYPE_ARRAY and cur.has(k) else null)

	func children(o: Node, r: Dictionary) -> void:
		var keep := {}
		for c in r["k"]:
			var cr: Dictionary = recs[c[1]]
			if not live.has(c[1]):
				var auto: bool = cr["n"] == "@"
				var cur = null
				if auto:
					for x in o.get_children():
						if str(x.name).begins_with("@") and fits(x, cr):
							cur = x
							break
				else:
					cur = o.get_node_or_null(NodePath(cr["n"]))
				if not fits(cur, cr):
					if cur:
						o.remove_child(cur)
						cur.queue_free()
					cur = create(cr)
					if cur and not auto:
						cur.name = cr["n"]
				bind(c[1], cur)
			var n = live[c[1]]
			if n and n.get_parent() != o:
				if n.get_parent():
					n.get_parent().remove_child(n)
				o.add_child(n)
			if n:
				keep[n] = true
		for c in o.get_children():
			if not keep.has(c):
				o.remove_child(c)
				c.queue_free()
		var at := 0
		for c in r["k"]:
			if live[c[1]]:
				o.move_child(live[c[1]], at)
				at += 1

	static func script(ref: Variant) -> Variant:
		if ref == null:
			return null
		if typeof(ref) == TYPE_ARRAY:
			var s: Script = load(ref[0])
			for k in str(ref[1]).split("."):
				s = s.get_script_constant_map()[k]
			return s
		return load(ref)

	## A new object. Constructors get empty values of the right type: every variable is set afterwards.
	func create(r: Dictionary) -> Object:
		if r.has("rng"):
			return RandomNumberGenerator.new()
		if r.get("f", "") != "":
			return load(r["f"]).instantiate()
		var s = script(r["s"])
		if s == null:
			if ClassDB.can_instantiate(r["c"]):
				return ClassDB.instantiate(r["c"])
			problems["cannot create a %s" % r["c"]] = true
			return null
		var args := []
		for m in s.get_script_method_list():
			if m["name"] == "_init":
				for a in m["args"].slice(0, m["args"].size() - m["default_args"].size()):
					args.append(RandomNumberGenerator.new() if a["class_name"] == &"RandomNumberGenerator" else type_convert(null, a["type"]) if a["type"] != TYPE_NIL and a["type"] != TYPE_OBJECT else (0 if a["type"] == TYPE_NIL else null))
				break
		var o = s.new.callv(args)
		if o == null:
			problems["cannot create a %s" % str(r["s"])] = true
		return o

	func dec(v: Variant) -> Variant:
		if typeof(v) != TYPE_ARRAY:
			return v
		match v[0]:
			"O":
				return live.get(v[1])
			"R":
				# A resource written inside a scene ("x.tscn::id") cannot be loaded alone: take the one in use.
				if files.has(v[1]):
					return files[v[1]]
				if str(v[1]).contains("::"):
					problems["a resource inside a scene is not in use any more: %s" % v[1]] = true
					return null
				return load(v[1])
			"S":
				return script(v[1])
			"N":
				return Engine.get_main_loop().root.get_node_or_null(NodePath(v[1]))
			"A":
				var out := []
				for x in v[1]:
					out.append(dec(x))
				return Array(out, v[2], v[3], script(v[4])) if v.size() > 2 else out
			"D":
				var d := {}
				for kv in v[1]:
					d[dec(kv[0])] = dec(kv[1])
				return d
		return null

	func assign(o: Object, r: Dictionary) -> void:
		if r.has("rng"):
			o.seed = r["rng"][0]
			o.state = r["rng"][1]
			return
		for p in r["p"]:
			var v = r["p"][p]
			if typeof(v) == TYPE_ARRAY and v[0] == "X":
				continue
			if typeof(v) == TYPE_ARRAY and v[0] == "D":
				var cur = o.get(p)  # keep a typed dictionary's type
				if typeof(cur) == TYPE_DICTIONARY and not cur.is_read_only():
					var d: Dictionary = dec(v)
					cur.clear()
					for k in d:
						cur[k] = d[k]
					continue
			o.set(p, dec(v))
		if o is Node:
			for g in r.get("g", []):
				if not o.is_in_group(g):
					o.add_to_group(g)
			if r.has("t"):
				var wait: float = o.wait_time
				o.start(maxf(r["t"], 0.0001))
				o.wait_time = wait


# -----------------------------------------------------------------------------------------------


## What differs between two snapshots, as readable paths: ["provinces[3].unrest: 0.2 -> 0.35", ...]
static func diff(a: Dictionary, b: Dictionary, limit := 20) -> Array:
	var out := []
	var seen := {}
	var queue := []
	for i in mini(a["roots"].size(), b["roots"].size()):
		queue.append([a["roots"][i], b["roots"][i], ""])
	while not queue.is_empty() and out.size() < limit:
		var q: Array = queue.pop_front()
		_diff(q[0], q[1], q[2], a, b, out, seen, queue, limit)
	for p in a.get("statics", {}):
		for n in a["statics"][p]:
			if b.get("statics", {}).has(p):
				_diff(a["statics"][p][n], b["statics"][p].get(n), "static %s.%s" % [p.get_file().get_basename(), n], a, b, out, seen, queue, limit)
	return out


static func _short(v: Variant) -> String:
	if typeof(v) == TYPE_ARRAY:
		return {"X": "something that cannot be saved", "O": "an object", "A": "a list of %d" % (v[1].size() if v.size() > 1 and typeof(v[1]) == TYPE_ARRAY else 0), "D": "a dictionary"}.get(v[0], str(v))
	var s := var_to_str(v)
	return s if s.length() < 60 else s.substr(0, 57) + "..."


static func _diff(x: Variant, y: Variant, path: String, a: Dictionary, b: Dictionary, out: Array, seen: Dictionary, queue: Array, limit: int) -> void:
	if out.size() >= limit:
		return
	var label := path.trim_prefix(".") if path != "" else "the world"
	if typeof(x) != typeof(y) or (typeof(x) == TYPE_ARRAY and x[0] != y[0]):
		out.append("%s: %s -> %s" % [label, _short(x), _short(y)])
		return
	if typeof(x) != TYPE_ARRAY:
		if typeof(x) >= TYPE_PACKED_BYTE_ARRAY and x.size() == y.size():
			for i in x.size():
				if x[i] != y[i]:
					out.append("%s[%d]: %s -> %s" % [label, i, str(x[i]), str(y[i])])
					if out.size() >= limit:
						return
		elif x != y and not (typeof(x) == TYPE_FLOAT and is_nan(x) and is_nan(y)):
			out.append("%s: %s -> %s" % [label, _short(x), _short(y)])
		return
	match x[0]:
		"O":
			var key := "%d:%d" % [x[1], y[1]]
			if seen.has(key):
				return
			seen[key] = true
			var r: Dictionary = a["objects"][x[1]]
			var s: Dictionary = b["objects"][y[1]]
			if r["c"] != s["c"]:
				out.append("%s: a %s -> a %s" % [label, r["c"], s["c"]])
				return
			if r.has("rng"):
				if r["rng"] != s["rng"]:
					out.append("%s: the random stream is at another place" % label)
				return
			for p in r["p"]:
				if s["p"].has(p):
					_diff(r["p"][p], s["p"][p], path + "." + p, a, b, out, seen, queue, limit)
			for extra in [["n", "its name"], ["t", "the timer's time left"], ["g", "its groups"], ["f", "its scene"]]:
				if r.get(extra[0]) != s.get(extra[0]):
					out.append("%s: %s: %s -> %s" % [label, extra[1], _short(r.get(extra[0])) if extra[0] != "g" else str(r.get("g")), _short(s.get(extra[0])) if extra[0] != "g" else str(s.get("g"))])
			if r["s"] != s["s"]:
				out.append("%s: script %s -> %s" % [label, str(r["s"]), str(s["s"])])
			if r.has("k"):
				if r["k"].size() != s["k"].size():
					out.append("%s: %d child nodes -> %d" % [label, r["k"].size(), s["k"].size()])
				for i in mini(r["k"].size(), s["k"].size()):
					queue.append([r["k"][i], s["k"][i], path + "/" + a["objects"][r["k"][i][1]]["n"]])
		"A":
			if x[1].size() != y[1].size():
				out.append("%s: %d items -> %d" % [label, x[1].size(), y[1].size()])
			for i in mini(x[1].size(), y[1].size()):
				_diff(x[1][i], y[1][i], "%s[%d]" % [path, i], a, b, out, seen, queue, limit)
		"D":
			# By key, not by place: a save that sorts its keys would otherwise look all wrong.
			var other := {}
			for kv in y[1]:
				other[var_to_str(kv[0])] = kv[1]
			var same_keys: bool = x[1].size() == y[1].size()
			var moved := false
			for i in x[1].size():
				var k := var_to_str(x[1][i][0])
				if not other.has(k):
					same_keys = false
					out.append("%s[%s]: is missing in the second" % [label, _short(x[1][i][0])])
					continue
				if same_keys and var_to_str(y[1][i][0]) != k:
					moved = true
				_diff(x[1][i][1], other[k], "%s[%s]" % [path, _short(x[1][i][0])], a, b, out, seen, queue, limit)
			if x[1].size() < y[1].size():
				out.append("%s: %d entries -> %d" % [label, x[1].size(), y[1].size()])
			if same_keys and moved:
				out.append("%s: the same entries in another order (loops over it run differently)" % label)
		"X":
			pass
		_:
			if x != y:
				out.append("%s: %s -> %s" % [label, str(x), str(y)])
