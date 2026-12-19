extends RefCounted
## Connects a game to KIE (causes, futures, balance, time travel). A project's own adapter,
## res://kie/adapter.gd, extends this file and normally needs only start() and step().
## `kie connect` writes a first version; `kie connect --check` proves that it works.
##
## A tick is whatever the game advances by: a day, a turn, a simulation step.

const KState := preload("res://addons/kie_sim/kie_state.gd")

## The object that holds the game's state (any object or node). start() must set it.
var sim: Object = null
## Parent for nodes: add the game here if it is a scene.
var host: Node = null
## The whole scene, when the simulation is only a node inside it. See open_scene().
var scene: Node = null
## true: the game runs by itself in _physics_process; one physics frame is one tick and step() is unused.
var frames := false
## Variables to report ("treasury", "provinces_population"). Empty: everything that can be found.
var watch: Array = []


## How open questions are answered: "first", "last" or "random" option. A setting like any other.
var decisions := "first"


## Create a fresh world. Same seed and params must give the same world.
func start(_seed_value: int, _params: Dictionary) -> void:
	push_error("kie/adapter.gd: start() is missing")


## Advance by one tick.
func step() -> void:
	push_error("kie/adapter.gd: step() is missing (or set frames = true)")


## Variables that a project adds to its adapter are settings too: the way a pretended player plays,
## for example `var style := "houses"`, can be compared like any rule of the game.
func is_own(name: String) -> bool:
	return name == "decisions" or (KState.script_vars(self).has(name) and not name in ["sim", "host", "scene", "frames", "watch"] and not name.begins_with("_"))


## Change a setting while the game runs. "tax_rate" is a variable of sim; "rules.tax" goes deeper.
## Returns false if there is no such setting.
func set_param(name: String, value: Variant) -> bool:
	if is_own(name):
		set(name, _like(get(name), value))
		return true
	if name.begins_with("add:"):  # one-off help: "add:stocks.food" = 40 gives 40 more, now
		var at := name.trim_prefix("add:")
		var now: Variant = sim
		var steps := at.split(".")
		if steps.size() > 1 and _child(sim, steps[0]) == null and autoloads().has(steps[0]):
			now = autoloads()[steps[0]]
			steps = steps.slice(1)
		for k in steps:
			now = _child(now, k)
		return _number(now) and set_param(at, now + value)
	var path := name.split(".")
	var o: Variant = sim
	if path.size() > 1 and _child(sim, path[0]) == null and autoloads().has(path[0]):
		o = autoloads()[path[0]]
		path = path.slice(1)
	for i in path.size() - 1:
		o = _child(o, path[i])
	var k := path[-1]
	if typeof(o) == TYPE_DICTIONARY and o.has(k):
		o[k] = _like(o[k], value)
		return true
	if typeof(o) == TYPE_OBJECT and o != null and k in o:
		o.set(k, _like(o.get(k), value))
		return true
	return false


## Numbers that describe the world at this tick; they become curves, conditions and results.
func vars() -> Dictionary:
	var all := find_all_vars()
	if watch.is_empty():
		return all
	var out := {}
	for k in watch:
		out[k] = all.get(k, 0)  # an empty list has no sums: nobody left means 0 people
	return out


## Only the given variables, for a condition that is checked every tick. Falls back to vars() when
## the project's adapter has its own.
func vars_only(names: Array) -> Dictionary:
	if get_script().source_code.contains("func vars("):
		return vars()
	var all := find_all_vars(names)
	var out := {}
	for k in names:
		if all.has(k) or watch.has(k):
			out[k] = all.get(k, 0)
	return out


## Places, cities, units...: { id: { "kind": ..., "fields": {...} } }. Numeric x and y put them on the map.
func entities() -> Dictionary:
	return find_entities(sim)


## Objects whose state is saved: the game and the project's autoloads.
func roots() -> Array:
	var out: Array = [sim]
	for n in autoloads().values():
		if n != sim:
			out.append(n)
	return out


var _autoloads := {}
var _autoloads_known := false


func autoloads() -> Dictionary:
	if not _autoloads_known:
		_autoloads_known = true
		for p in ProjectSettings.get_property_list():
			if p["name"].begins_with("autoload/"):
				var id: String = p["name"].trim_prefix("autoload/")
				var n := host.get_tree().root.get_node_or_null(NodePath(id))
				if n and not n.is_ancestor_of(host):
					_autoloads[id] = n
	return _autoloads


## Open a scene whose inner node is the simulation. Everything in it stands still (interface, timers,
## cameras): step() is the only clock. Returns the node.
func open_scene(path: String, node: NodePath, seed_value: int) -> Node:
	scene = load(path).instantiate()
	plant_seed([scene] + autoloads().values(), seed_value)
	scene.process_mode = Node.PROCESS_MODE_DISABLED
	host.add_child(scene)
	return scene.get_node(node)


## Games often keep their seed in a variable ("world_seed"), as a number or a text. Set every one that
## can be reached, before the game reads it. Returns how many.
static func plant_seed(from: Array, seed_value: int) -> int:
	var n := 0
	var re := RegEx.create_from_string("(?i)(^|_)seed$")
	var todo := from.filter(func(o): return o != null)
	var seen := {}
	while not todo.is_empty() and seen.size() < 3000:
		var o: Object = todo.pop_back()
		if seen.has(o.get_instance_id()):
			continue
		seen[o.get_instance_id()] = true
		if o is Node:
			todo.append_array(o.get_children())
		for k in KState.script_vars(o):
			var v = o.get(k)
			if typeof(v) in [TYPE_INT, TYPE_STRING] and re.search(k):
				o.set(k, seed_value if typeof(v) == TYPE_INT else str(seed_value))
				n += 1
			elif _inner(v):
				todo.append(v)
	return n


## Override both for games with their own complete save format (for example a C++ core).
func save_state() -> Variant:
	return KState.capture(roots())


func load_state(state: Variant) -> void:
	for p in KState.restore(roots(), state):
		push_error("KIE: " + p)


## Other luck from here on, same world.
func reseed(seed_value: int) -> void:
	KState.reseed(roots(), seed_value)


# ----------------------------------------------------------------------------------- helpers


## Does the game hold an open question? (null, "", {}, [], false and 0 mean no)
static func is_waiting(v: Variant) -> bool:
	return not v.is_empty() if typeof(v) in [TYPE_DICTIONARY, TYPE_ARRAY, TYPE_STRING] else bool(v)


## The number of the option to take. `allowed`: the numbers that are possible, if the game limits them.
func choose(question: Variant, allowed: Array = []) -> int:
	var ids := allowed.all(func(x): return typeof(x) == TYPE_INT)
	var n := allowed.size() if not allowed.is_empty() else maxi(1, _options(question, 0))
	var i := 0
	if decisions == "last":
		i = n - 1
	elif decisions == "random":
		i = randi() % n  # the runner seeds this per tick, so a replay decides the same
	return allowed[i] if ids and not allowed.is_empty() else i


## How many options does a question offer? Looks for a list called choices, options or answers.
static func _options(v: Variant, depth: int) -> int:
	if depth > 3 or v == null:
		return 0
	for k in ["choices", "options", "answers"]:
		var x = _child(v, k) if typeof(v) in [TYPE_DICTIONARY, TYPE_OBJECT] else null
		if typeof(x) == TYPE_ARRAY:
			return x.size()
	if typeof(v) == TYPE_DICTIONARY:
		for x in v.values():
			if typeof(x) == TYPE_DICTIONARY or (typeof(x) == TYPE_OBJECT and x != null):
				var n := _options(x, depth + 1)
				if n:
					return n
	return 0


static func _child(o: Variant, k: String) -> Variant:
	if typeof(o) == TYPE_DICTIONARY:
		return o.get(k)
	if typeof(o) == TYPE_OBJECT and o != null:
		return o.get(k)
	return null


static func _like(old: Variant, value: Variant) -> Variant:
	return type_convert(value, typeof(old)) if typeof(old) in [TYPE_INT, TYPE_FLOAT, TYPE_BOOL, TYPE_STRING, TYPE_STRING_NAME] else value


static func _number(v: Variant) -> bool:
	return typeof(v) in [TYPE_INT, TYPE_FLOAT, TYPE_BOOL]


static func _is_packed(v: Variant) -> bool:
	return typeof(v) in [TYPE_PACKED_BYTE_ARRAY, TYPE_PACKED_INT32_ARRAY, TYPE_PACKED_INT64_ARRAY, TYPE_PACKED_FLOAT32_ARRAY, TYPE_PACKED_FLOAT64_ARRAY]


static func _scripted(v: Variant) -> bool:
	return typeof(v) == TYPE_OBJECT and is_instance_valid(v) and v.get_script() != null


## An object that belongs to its owner: not a node, not a definition loaded from a file.
static func _inner(v: Variant) -> bool:
	return _scripted(v) and not v is Node and not v is Script and not (v is Resource and v.resource_path != "")


static func _fields(o: Object) -> Dictionary:
	var f := {}
	for n in KState.script_vars(o):
		var v = o.get(n)
		if _number(v):
			f[n] = v
		elif v is Vector2 or v is Vector2i:
			if n in ["position", "pos", "cell", "location"]:
				f["x"] = v.x
				f["y"] = v.y
	if o is Node2D or o is Control:
		f["x"] = o.position.x
		f["y"] = o.position.y
	elif o is Node3D:
		f["x"] = o.position.x
		f["y"] = o.position.z
	return f


static var _key_cache := {}


static func _key(a: String, b: Variant) -> String:
	var raw := a + "_" + str(b)
	if not _key_cache.has(raw):
		_key_cache[raw] = raw.validate_node_name().to_snake_case().replace(" ", "_").replace("-", "_")
	return _key_cache[raw]


## All numbers of the game: the simulation first, then what it owns (up to three steps inside), then autoloads.
func find_all_vars(only: Array = []) -> Dictionary:
	var seen := {}
	var out := find_vars(sim, 250, only, "", seen)
	var all := autoloads()
	for id in all:
		if all[id] != sim and out.size() < 250:
			out.merge(find_vars(all[id], 60, only, _key(id, ""), seen))
	return out


## Numbers found on an object: its own variables, sums over its lists, and its total_...() methods.
static func find_vars(o: Object, limit := 150, only: Array = [], prefix := "", seen := {}, depth := 0) -> Dictionary:
	var out := {}
	var inner := []
	# `seen`: a second list of the same things (an index by name) is not counted again
	if o == null:
		return out
	seen[o.get_instance_id()] = true
	for raw in KState.script_vars(o):
		var n: String = prefix + raw
		if not only.is_empty() and not only.any(func(x): return x == n or x.begins_with(_key(n, ""))):
			continue
		var v = o.get(raw)
		if _inner(v):
			if depth < 3 and not seen.has(v.get_instance_id()):
				inner.append([v, _key(n, "")])
			continue
		if _number(v):
			out[n] = v
		elif v is Vector2 or v is Vector2i or v is Vector3 or v is Vector3i:
			out[_key(n, "x")] = v.x
			out[_key(n, "y")] = v.y
			if v is Vector3 or v is Vector3i:
				out[_key(n, "z")] = v.z
		elif _is_packed(v):
			var s := 0.0
			for x in v:
				s += x
			out[n] = s
		elif typeof(v) == TYPE_ARRAY or typeof(v) == TYPE_DICTIONARY:
			var items: Array = v if typeof(v) == TYPE_ARRAY else v.values()
			if typeof(v) == TYPE_DICTIONARY and not items.is_empty() and v.size() <= 40 and _number(items[0]):
				for k in v:
					if _number(v[k]):
						out[_key(n, k)] = v[k]
			else:
				if not items.is_empty() and items.all(func(x): return _scripted(x) and seen.has(x.get_instance_id())):
					continue
				out[_key(n, "count")] = items.size()
				for x in items:
					if _scripted(x):
						seen[x.get_instance_id()] = true
						var f := _fields(x)
						for k in f:
							if k != "id" and k != "x" and k != "y":
								out[_key(n, k)] = out.get(_key(n, k), 0.0) + float(f[k])
					elif _number(x) and typeof(v) == TYPE_ARRAY:
						out[n] = out.get(n, 0.0) + float(x)
		if out.size() >= limit:
			break
	for m in _summaries(o):
		if only.is_empty() or only.has(prefix + m):
			out[prefix + m] = o.call(m)
	for x in inner:
		if out.size() < limit and not seen.has(x[0].get_instance_id()):
			out.merge(find_vars(x[0], limit - out.size(), only, x[1], seen, depth + 1))
	return out


static var _summary_cache := {}


## Methods such as total_population() that take nothing and return a number.
static func _summaries(o: Object) -> Array:
	var s: Script = o.get_script()
	if s == null:
		return []
	if not _summary_cache.has(s):
		var re := RegEx.create_from_string("^(total|mean|average|count|sum|num|max|min)_")
		_summary_cache[s] = s.get_script_method_list().filter(func(m): return m["args"].is_empty() and m["return"]["type"] in [TYPE_INT, TYPE_FLOAT] and re.search(m["name"]) != null).map(func(m): return m["name"])
	return _summary_cache[s]


## Lists of objects, child nodes with scripts, and lists of equal length that describe the same things.
static func find_entities(o: Object, limit := 2000) -> Dictionary:
	var out := {}
	if o == null:
		return out
	var columns := {}
	var seen := {}
	for n in KState.script_vars(o):
		var v = o.get(n)
		if typeof(v) == TYPE_ARRAY or typeof(v) == TYPE_DICTIONARY:
			var keys: Array = range(v.size()) if typeof(v) == TYPE_ARRAY else v.keys()
			for k in keys:
				if out.size() < limit and _scripted(v[k]) and not seen.has(v[k].get_instance_id()):
					seen[v[k].get_instance_id()] = true
					# Its own id or node name: a place in a list changes when an earlier one disappears.
					var named: bool = v[k] is Node and not str(v[k].name).begins_with("@")
					var id = v[k].get("id") if "id" in v[k] else str(v[k].name) if named else k
					out[str(id) if named and not "id" in v[k] else "%s_%s" % [n, str(id)]] = {"kind": n, "fields": _fields(v[k])}
		elif _is_packed(v) and v.size() >= 2 and v.size() <= limit:
			columns[v.size()] = columns.get(v.size(), []) + [n]
	if o is Node:
		for c in o.get_children():
			if _scripted(c) and out.size() < limit and not seen.has(c.get_instance_id()):
				out[str(c.name)] = {"kind": c.get_class(), "fields": _fields(c)}
	if out.is_empty():
		for size in columns:
			if columns[size].size() >= 2:
				for i in size:
					var f := {}
					for n in columns[size]:
						f[n] = o.get(n)[i]
					out["%d" % i if columns.size() == 1 else "%d_%d" % [size, i]] = {"kind": "row", "fields": f}
	return out


## For `kie connect`: every number and switch that could be a setting, with its current value.
func find_all_settings() -> Array:
	var seen := {}
	var out := find_settings(sim, "", seen)
	for id in autoloads():
		if autoloads()[id] != sim:
			out.append_array(find_settings(autoloads()[id], id + ".", seen))
	return out


static func find_settings(o: Object, prefix := "", seen := {}, depth := 0) -> Array:
	var out := []
	if o == null or seen.has(o.get_instance_id()):
		return out
	seen[o.get_instance_id()] = true
	var hints := {}
	for p in o.get_property_list():
		hints[p["name"]] = [p["hint"], p["hint_string"], p["usage"]]
	for n in KState.script_vars(o):
		var v = o.get(n)
		if _number(v):
			out.append({"name": prefix + n, "type": typeof(v), "value": v, "hint": hints[n][0], "hint_string": hints[n][1], "exported": bool(hints[n][2] & PROPERTY_USAGE_EDITOR)})
		elif typeof(v) == TYPE_DICTIONARY and v.size() <= 80:
			for k in v:
				if typeof(k) in [TYPE_STRING, TYPE_STRING_NAME] and _number(v[k]) and not str(k).contains("."):
					out.append({"name": "%s%s.%s" % [prefix, n, k], "type": typeof(v[k]), "value": v[k], "hint": 0, "hint_string": "", "exported": false})
		elif _inner(v) and depth < 3:
			out.append_array(find_settings(v, "%s%s." % [prefix, n], seen, depth + 1))
	return out
