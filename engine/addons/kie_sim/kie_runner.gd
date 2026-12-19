extends Node
## Runs any connected game (res://kie/adapter.gd) for KIE: seeds, settings, snapshots, time travel,
## curves and the world map. Started by `kie`, never by the game itself.

const KSim := preload("res://addons/kie_sim/kie_sim.gd")
const KWorld := preload("res://addons/kie_sim/kie_world.gd")
const KChronos := preload("res://addons/kie_sim/kie_chronos.gd")
const KState := preload("res://addons/kie_sim/kie_state.gd")
const ADAPTER := "res://kie/adapter.gd"
const BUDGET_US := 12000

var game: RefCounted
var tick := 0
var start_tick := 0
var ticks := 360
var world_seed := 0
var params := {}
var checkpoint_every := 30
var curve_every := 1
var snap_every := 0
var _break_names: Array = []
var tick_usec := 0
var t_prev := 0
var _args := {}
var _last_vars := {}
var _over := false
var _started := false


func _ready() -> void:
	process_physics_priority = -1000000  # before the game's own nodes
	for a in OS.get_cmdline_user_args():
		if a.begins_with("--kie-") and a.contains("="):
			var kv := a.trim_prefix("--kie-").split("=", true, 1)
			_args[kv[0]] = kv[1]
	if _args.has("diff"):
		_print_diff(_args["diff"].split("|"))
		return
	var script = load(ADAPTER)
	if script == null:
		push_error("KIE: cannot load " + ADAPTER)
		get_tree().quit(2)
		return
	game = script.new()
	game.host = self
	ticks = KSim.frames(360)
	checkpoint_every = maxi(30, ticks / 8)
	curve_every = maxi(1, ticks / 2000)
	snap_every = int(_args.get("chronos-every", "0"))
	if _args.has("break"):
		for m in RegEx.create_from_string("[A-Za-z_]\\w*").search_all(_args["break"]):
			_break_names.append(m.get_string())
	var given = JSON.parse_string(_args.get("params", "{}"))
	if typeof(given) != TYPE_DICTIONARY:
		given = {}
	var snap := {}
	world_seed = KSim.run_seed()
	if _args.has("snapshot-in"):
		snap = KChronos.load_snapshot(_args["snapshot-in"])
		world_seed = int(snap["seed"])
		params = snap["params"].duplicate()
	else:
		params = given.duplicate()
	seed(hash("kie:%d:start" % world_seed))
	game.start(world_seed, params)
	if game.sim == null:
		push_error("KIE: start() in kie/adapter.gd did not set sim")
		get_tree().quit(2)
		return
	if game.sim is Node and not game.sim.is_inside_tree():
		add_child(game.sim)
	if game.sim is Node:
		var top: Node = game.scene if game.scene else game.sim
		var mode := top.process_mode
		if is_ancestor_of(top):
			top.process_mode = Node.PROCESS_MODE_DISABLED  # step() is the only clock
		await _settle()
		if game.frames:
			top.process_mode = Node.PROCESS_MODE_INHERIT if game.scene else mode
	if snap.is_empty():
		for k in params:
			_apply(k, params[k], true)
	else:
		game.load_state(snap["state"])
		for k in params:
			if game.is_own(k):  # belongs to the adapter, not to the saved world
				game.set_param(k, params[k])
		tick = int(snap["tick"])
		for k in given:
			params[k] = given[k]
			_apply(k, given[k], false)
		if KSim.run_seed() != world_seed:
			world_seed = KSim.run_seed()
			game.reseed(world_seed)
	start_tick = tick
	if _args.has("probe"):
		_probe(int(_args["probe"]))
		return
	_last_vars = _vars()
	KChronos.configure(PackedStringArray(_last_vars.keys()))
	_started = true


## Scenes go on building for some frames (deferred calls, maps made row by row). The world is ready
## when nothing has changed for three frames.
func _settle() -> void:
	var last := ""
	var same := 0
	for i in 600:
		await get_tree().process_frame
		var h := _state_hash()
		same = same + 1 if h == last else 0
		last = h
		if same >= 3:
			return
	push_warning("KIE: the world never came to rest within 600 frames")


## Constructor-only settings are used by start(); they are no variables and cannot change later.
func _apply(k: String, v: Variant, fresh: bool) -> void:
	if not game.set_param(k, v) and not fresh:
		push_warning("KIE: the setting %s cannot change while the game runs" % k)


func _vars() -> Dictionary:
	var v: Dictionary = game.vars()
	var out := {"tick": tick}
	for k in v:
		out[k] = int(v[k]) if typeof(v[k]) == TYPE_BOOL else v[k]
	return out


func _physics_process(_delta: float) -> void:
	if not _started or _over:
		return
	if game.frames:
		if t_prev:
			tick_usec += Time.get_ticks_usec() - t_prev
		t_prev = Time.get_ticks_usec()
		if _before_tick():
			return
		tick += 1
		return
	# Nodes: one tick per frame, because the engine removes freed nodes only between frames.
	var until := 0 if game.sim is Node else Time.get_ticks_usec() + BUDGET_US
	while true:
		if _before_tick():
			return
		var t0 := Time.get_ticks_usec()
		game.step()
		tick += 1
		tick_usec += Time.get_ticks_usec() - t0
		if Time.get_ticks_usec() >= until:
			return


## Everything that happens between two ticks. Returns true when the run is over.
func _before_tick() -> bool:
	if tick - start_tick >= ticks:
		_finish()
		return true
	# Games that use the global randf(): each tick gets its own stream, so a restored run
	# draws the same numbers as the original.
	seed(hash("kie:%d:%d" % [world_seed, tick]))
	# Reading the world costs time: only when somebody looks (a condition, a curve, a snapshot).
	var curve: bool = KWorld.enabled() and tick % curve_every == 0
	if curve or (snap_every and tick % snap_every == 0):
		_last_vars = _vars()
	elif not _break_names.is_empty():
		var some: Dictionary = game.vars_only(_break_names)
		for k in some:
			_last_vars[k] = int(some[k]) if typeof(some[k]) == TYPE_BOOL else some[k]
		_last_vars["tick"] = tick
	if KWorld.enabled():
		if curve:
			for k in _last_vars:
				if k != "tick":
					KWorld.series(tick, k, float(_last_vars[k]))
		if KWorld.should_snapshot(tick):
			var all: Dictionary = game.entities()
			for id in all:
				KWorld.entity(tick, id, all[id]["kind"], all[id]["fields"])
	if KChronos.on_tick(tick, _snapshot, _last_vars, _vars):
		_finish()
		return true
	if tick > start_tick and tick % checkpoint_every == 0:
		KSim.checkpoint(tick, _state_hash())
	return false


func _state_hash() -> String:
	var s = game.save_state()
	return KState.state_hash(s) if typeof(s) == TYPE_DICTIONARY and s.has("objects") else KChronos.state_hash(s)


func _snapshot() -> Dictionary:
	var s = game.save_state()
	# The hash covers the state only: warnings are notes for people.
	return {"schema": "kie-twin/1", "seed": world_seed, "params": params, "tick": tick, "state": s}


func _finish() -> void:
	_over = true
	_last_vars = _vars()
	KChronos.on_finish(tick, _snapshot, _last_vars)
	for k in _last_vars:
		if k != "tick":
			KSim.metric(k, float(_last_vars[k]), tick)
	KSim.metric("tick_us", float(tick_usec) / maxi(1, tick - start_tick), tick)
	if _args.has("snapshot-out"):
		var f := FileAccess.open(_args["snapshot-out"], FileAccess.WRITE)
		f.store_var(_snapshot())
		f.close()
	KWorld.close(tick)
	KSim.done(get_tree(), tick - start_tick)


func _probe(n: int) -> void:
	var before: Dictionary = game.find_all_vars()
	var settings: Array = game.find_all_settings()
	var first := {}
	for s in settings:
		first[s["name"]] = s["value"]
	var changed := {}
	for i in n:
		seed(hash("kie:%d:%d" % [world_seed, i]))
		if game.frames:
			await get_tree().physics_frame
		else:
			game.step()
			if game.sim is Node:
				await get_tree().physics_frame
		if i % 10 == 9 or i == n - 1:
			for s in game.find_all_settings():
				if first.get(s["name"]) != s["value"]:
					changed[s["name"]] = true
			var now: Dictionary = game.find_all_vars()
			for k in now:
				if before.get(k) != now[k]:
					changed["var:" + k] = true
	var after: Dictionary = game.find_all_vars()
	var rows := []
	for k in after:
		rows.append({"name": k, "before": before.get(k), "after": after[k], "changes": changed.has("var:" + k)})
	for s in settings:
		s["changes"] = changed.has(s["name"])
	var snap = game.save_state()
	print("KIE_PROBE ", JSON.stringify({"vars": rows, "settings": settings, "entities": game.entities().size(), "warnings": snap.get("warnings", []) if typeof(snap) == TYPE_DICTIONARY else [], "objects": snap["objects"].size() if typeof(snap) == TYPE_DICTIONARY and snap.has("objects") else null}))
	get_tree().quit(0)


func _print_diff(files: PackedStringArray) -> void:
	var a := KChronos.load_snapshot(files[0])
	var b := KChronos.load_snapshot(files[1])
	var out := []
	if typeof(a.get("state")) == TYPE_DICTIONARY and a["state"].has("objects"):
		out = KState.diff(a["state"], b["state"])
	print("KIE_DIFF ", JSON.stringify(out))
	get_tree().quit(0)
