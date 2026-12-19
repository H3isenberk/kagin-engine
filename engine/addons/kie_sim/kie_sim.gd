class_name KieSim
extends RefCounted
## KIE Simulation Grid helper. Copy this file into a project (any folder) to make its
## simulations measurable by `kie sim run`. It only prints to stdout and reads command
## line arguments, so it is safe to leave in shipped games: without the --kie-* arguments
## every call is a cheap no-op apart from `run_seed()` and `param()` returning defaults.
##
## Output protocol (one line each, parsed by the runner):
##   KIE_METRIC {"name": "...", "value": 1.5, "frame": 120}
##   KIE_STATE {"frame": 120, "hash": "..."}       # determinism checkpoints
##   KIE_ASSERT {"name": "...", "ok": true, "detail": "..."}
##   KIE_DONE {"frames": 600}
##
## Automated playtesting: call `KieSim.drive(get_tree())` once (e.g. in _ready). Under the
## runner it adds a driver node that, before the game's own physics step each frame, presses
## and releases input actions from a replay file and/or a seeded random bot, and can record
## every action change (from a person playing in the editor, or from the bot) for replay.

static var _args: Dictionary = {}
static var _parsed := false


static func _parse() -> void:
	if _parsed:
		return
	_parsed = true
	for a in OS.get_cmdline_user_args():
		if a.begins_with("--kie-") and a.contains("="):
			var kv := a.trim_prefix("--kie-").split("=", true, 1)
			_args[kv[0]] = kv[1]


## True when the game was started by the KIE simulation runner.
static func active() -> bool:
	_parse()
	return _args.has("run")


## Deterministic seed for this run (default 0). Seed every RandomNumberGenerator from it.
static func run_seed() -> int:
	_parse()
	return int(_args.get("seed", "0"))


## Scenario parameter (from a parameter sweep), parsed from JSON, or the default.
static func param(name: String, default: Variant = null) -> Variant:
	_parse()
	if not _args.has("params"):
		return default
	var p = JSON.parse_string(_args["params"])
	if typeof(p) == TYPE_DICTIONARY and p.has(name):
		return p[name]
	return default


## Number of simulation steps the runner asked for, or the default.
static func frames(default: int = 600) -> int:
	_parse()
	return int(_args.get("frames", str(default)))


static func metric(name: String, value: float, frame: int = -1) -> void:
	if not active():
		return
	print("KIE_METRIC ", JSON.stringify({"name": name, "value": value, "frame": frame}))


## Record a determinism checkpoint: pass any state (Dictionary/Array/values) that should
## be identical for identical seeds. Only its hash is printed.
static func checkpoint(frame: int, state: Variant) -> void:
	if not active():
		return
	var h := var_to_str(state).sha256_text()
	print("KIE_STATE ", JSON.stringify({"frame": frame, "hash": h}))


static func check(name: String, ok: bool, detail: String = "") -> void:
	if not active():
		return
	print("KIE_ASSERT ", JSON.stringify({"name": name, "ok": ok, "detail": detail}))


## Finish the run and quit the engine.
static func done(tree: SceneTree, frames_run: int) -> void:
	if not active():
		return
	print("KIE_DONE ", JSON.stringify({"frames": frames_run}))
	tree.quit(0)


## Start the input driver (no-op unless the runner passed --kie-inputs or --kie-record).
static func drive(tree: SceneTree) -> void:
	_parse()
	if not (_args.has("inputs") or _args.has("record")):
		return
	var plan: Dictionary = {}
	if _args.has("inputs"):
		var parsed = JSON.parse_string(FileAccess.get_file_as_string(_args["inputs"]))
		if typeof(parsed) == TYPE_DICTIONARY:
			plan = parsed
		else:
			push_error("KieSim: cannot read input plan " + str(_args["inputs"]))
	var d := _Driver.new()
	d.name = "KieInputDriver"
	d.setup(plan, run_seed(), _args.get("record", ""))
	tree.root.add_child.call_deferred(d)


class _Driver extends Node:
	var frame := 0
	var events: Array = []          # replay: [{frame, action, pressed}], sorted
	var next_event := 0
	var bot: Dictionary = {}
	var rng := RandomNumberGenerator.new()
	var bot_action := ""
	var bot_until := 0
	var record_path := ""
	var recorded: Array = []

	func setup(plan: Dictionary, seed_value: int, p_record: String) -> void:
		process_priority = -100000  # run before the game every frame
		process_physics_priority = -100000
		events = plan.get("events", [])
		events.sort_custom(func(a, b): return int(a["frame"]) < int(b["frame"]))
		bot = plan.get("bot", {})
		rng.seed = hash(str(seed_value) + ":kie-bot")
		record_path = p_record
		for a in plan.get("actions", bot.get("actions", [])):
			if not InputMap.has_action(a):
				InputMap.add_action(a)

	func _apply(action: String, pressed: bool) -> void:
		if not InputMap.has_action(action):
			InputMap.add_action(action)
		if pressed:
			Input.action_press(action)
		else:
			Input.action_release(action)
		if record_path != "":
			recorded.append({"frame": frame, "action": action, "pressed": pressed})

	func _physics_process(_delta: float) -> void:
		while next_event < events.size() and int(events[next_event]["frame"]) <= frame:
			var e: Dictionary = events[next_event]
			_apply(e["action"], bool(e["pressed"]))
			next_event += 1
		if not bot.is_empty() and frame >= bot_until:
			if bot_action != "":
				_apply(bot_action, false)
				bot_action = ""
			var actions: Array = bot.get("actions", [])
			var idle: float = float(bot.get("idle", 0.2))
			if actions.size() > 0 and rng.randf() >= idle:
				bot_action = actions[rng.randi_range(0, actions.size() - 1)]
				_apply(bot_action, true)
			bot_until = frame + rng.randi_range(int(bot.get("hold_min", 5)), int(bot.get("hold_max", 30)))
		frame += 1

	func _input(event: InputEvent) -> void:
		# A person playing (GUI): record action changes as they arrive.
		if record_path == "" or not bot.is_empty() or event.is_echo():
			return
		for a in InputMap.get_actions():
			if String(a).begins_with("ui_"):
				continue
			if event.is_action_pressed(a):
				recorded.append({"frame": frame, "action": String(a), "pressed": true})
			elif event.is_action_released(a):
				recorded.append({"frame": frame, "action": String(a), "pressed": false})

	func _exit_tree() -> void:
		if record_path == "":
			return
		var f := FileAccess.open(record_path, FileAccess.WRITE)
		if f:
			f.store_string(JSON.stringify({"schema": "kie-inputs/1", "events": recorded}, " "))
