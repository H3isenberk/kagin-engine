## KIE Chronos: snapshot timeline support for a project's simulation runner (optional).
## The runner owns its state; this helper only decides when to capture, hashes the state,
## writes compressed snapshots and evaluates historical breakpoints.
##
## User args: --kie-chronos-dir=<dir> --kie-chronos-every=<ticks> [--kie-chronos-max=<n>]
##            [--kie-break=<expression over the vars the runner reports>]
## Output lines: KIE_CHRONOS {"kind":"snap","tick":..,"hash":"..","bytes":..,"vars":{..}}
##               KIE_CHRONOS {"kind":"break","tick":..,"expr":"..","vars":{..}}
## Snapshots: <dir>/t<tick>.snapz, a zstd-compressed Variant (FileAccess.open_compressed).
extends RefCounted

static var _dir := ""
static var _every := 0
static var _max := 100000
static var _count := 0
static var _break_expr: Expression = null
static var _break_src := ""
static var _break_names := PackedStringArray()
static var _configured := false
static var _last_tick := -1


static func _arg(name: String) -> String:
	for a in OS.get_cmdline_user_args():
		if a.begins_with("--kie-" + name + "="):
			return a.split("=", true, 1)[1]
	return ""


static func configure(var_names: PackedStringArray) -> void:
	_configured = true
	_dir = _arg("chronos-dir")
	_every = int(_arg("chronos-every")) if _arg("chronos-every") != "" else 0
	if _arg("chronos-max") != "":
		_max = int(_arg("chronos-max"))
	_break_src = _arg("break")
	if _break_src != "":
		_break_names = var_names
		_break_expr = Expression.new()
		var err := _break_expr.parse(_break_src, var_names)
		if err != OK:
			push_error("KIE Chronos: invalid breakpoint expression: " + _break_expr.get_error_text())
			_break_expr = null
	if _dir != "":
		DirAccess.make_dir_recursive_absolute(_dir)


static func enabled() -> bool:
	return _dir != "" and _every > 0


## SHA-256 of the state's binary encoding: equal states give equal hashes on the same build.
static func state_hash(state) -> String:
	var ctx := HashingContext.new()
	ctx.start(HashingContext.HASH_SHA256)
	ctx.update(var_to_bytes(state))
	return ctx.finish().hex_encode()


## Call once per tick before stepping. Returns true when a breakpoint fired (stop the run).
## `full` (optional) returns all variables, for runners that pass only those of the condition.
static func on_tick(tick: int, snapshot: Callable, vars: Dictionary, full := Callable()) -> bool:
	if enabled() and tick % _every == 0 and _count < _max:
		_capture(tick, snapshot, vars)
	if _break_expr != null:
		var values := []
		for n in _break_names:
			values.append(vars.get(n, 0))
		var hit = _break_expr.execute(values, null, false)
		if not _break_expr.has_execute_failed() and hit == true:
			print("KIE_CHRONOS " + JSON.stringify({"kind": "break", "tick": tick, "expr": _break_src, "vars": full.call() if full.is_valid() else vars}))
			return true
	return false


## Call when the run ends: captures the final state too, so every timeline ends on a snapshot.
static func on_finish(tick: int, snapshot: Callable, vars: Dictionary) -> void:
	if enabled() and _last_tick != tick and _count < _max:
		_capture(tick, snapshot, vars)


static func _capture(tick: int, snapshot: Callable, vars: Dictionary) -> void:
	_last_tick = tick
	var snap: Dictionary = snapshot.call()
	var path := _dir.path_join("t%d.snapz" % tick)
	var f := FileAccess.open_compressed(path, FileAccess.WRITE, FileAccess.COMPRESSION_ZSTD)
	if f:
		f.store_var(snap)
		f.close()
		_count += 1
		var bytes := FileAccess.get_file_as_bytes(path).size()
		print("KIE_CHRONOS " + JSON.stringify({"kind": "snap", "tick": tick, "hash": state_hash(snap["state"]), "bytes": bytes, "vars": vars}))


## Load a snapshot written by Chronos (.snapz) or a plain Digital Twin snapshot (.snap).
static func load_snapshot(path: String) -> Dictionary:
	var f: FileAccess
	if path.ends_with(".snapz"):
		f = FileAccess.open_compressed(path, FileAccess.READ, FileAccess.COMPRESSION_ZSTD)
	else:
		f = FileAccess.open(path, FileAccess.READ)
	if f == null:
		push_error("KIE Chronos: cannot open snapshot " + path)
		return {}
	var d = f.get_var()  # objects are not allowed (default), so a snapshot cannot carry code
	return d if d is Dictionary else {}
