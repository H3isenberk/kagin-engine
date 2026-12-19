extends RefCounted
## KIE World Observatory + Causality recorder. Optional instrumentation for simulations.
##
## Usage (all calls are cheap no-ops unless the runner passed --kie-world=<file>):
##   const KWorld := preload("res://addons/kie_sim/kie_world.gd")
##   var id := KWorld.event(tick, "harvest", "agriculture", {"entity": "p3", "amount": 120.0}, [parent_id])
##   KWorld.transfer(tick, "trade", "food", 40.0, "p1", "p3", [id])
##   KWorld.decision(tick, "council", "raise_tax", {"treasury": 10.0}, {"tax_rate": 0.3}, [id])
##   KWorld.change(tick, "p3", "unrest", 0.2, 0.35, [id])
##   KWorld.series(tick, "food_total", 1234.0)
##   if KWorld.should_snapshot(tick): KWorld.entity(tick, "p3", "province", {"population": 900.0})
##   KWorld.flush() at the end (KieSim.done flushes too if you call it after).
##
## Output: JSON lines in the file named by --kie-world, one record per line:
##   {"r":"event","id":12,"t":40,"type":"harvest","sys":"agriculture","data":{...},"parents":[3,7]}
##   {"r":"transfer", ... "res":"food","amount":40,"from":"p1","to":"p3"}   (also an event: has id)
##   {"r":"decision", ... "inputs":{...},"outputs":{...}}                    (also an event: has id)
##   {"r":"change","id":..,"t":..,"entity":"p3","field":"unrest","old":0.2,"new":0.35,"parents":[..]}
##   {"r":"series","t":40,"name":"food_total","v":1234.0}
##   {"r":"entity","t":40,"id":"p3","kind":"province","f":{...}}
## Parent links are RECORDED causality: the simulation itself states "this happened because of
## that". KIE never invents them. Event ids are sequential, so identical runs give identical ids.

static var _on := false
static var _ready := false
static var _path := ""
static var _sample := 30
static var _buf: PackedStringArray = PackedStringArray()
static var _next_id := 1
static var _max_records := 2000000
static var _records := 0
static var _dropped := 0


static func _init_once() -> void:
	if _ready:
		return
	_ready = true
	for a in OS.get_cmdline_user_args():
		if a.begins_with("--kie-world="):
			_path = a.trim_prefix("--kie-world=")
			_on = _path != ""
		elif a.begins_with("--kie-world-sample="):
			_sample = max(1, int(a.trim_prefix("--kie-world-sample=")))
		elif a.begins_with("--kie-world-max="):
			_max_records = max(1000, int(a.trim_prefix("--kie-world-max=")))
	if _on:
		var f := FileAccess.open(_path, FileAccess.WRITE)
		if f == null:
			push_error("KieWorld: cannot write " + _path)
			_on = false


## True when world recording is on (use it to skip building expensive payloads).
static func enabled() -> bool:
	_init_once()
	return _on


static func should_snapshot(tick: int) -> bool:
	return enabled() and tick % _sample == 0


static func _emit(rec: Dictionary) -> void:
	if _records >= _max_records:
		_dropped += 1
		return
	_records += 1
	_buf.append(JSON.stringify(rec))
	if _buf.size() >= 4096:
		flush()


static func event(tick: int, type: String, system: String, data: Dictionary = {}, parents: Array = []) -> int:
	if not enabled():
		return 0
	var id := _next_id
	_next_id += 1
	_emit({"r": "event", "id": id, "t": tick, "type": type, "sys": system, "data": data, "parents": parents})
	return id


static func transfer(tick: int, system: String, resource: String, amount: float, from: String, to: String, parents: Array = []) -> int:
	if not enabled():
		return 0
	var id := _next_id
	_next_id += 1
	_emit({"r": "transfer", "id": id, "t": tick, "type": "transfer", "sys": system, "res": resource, "amount": amount, "from": from, "to": to, "parents": parents})
	return id


static func decision(tick: int, actor: String, choice: String, inputs: Dictionary, outputs: Dictionary, parents: Array = []) -> int:
	if not enabled():
		return 0
	var id := _next_id
	_next_id += 1
	_emit({"r": "decision", "id": id, "t": tick, "type": choice, "sys": "decision", "actor": actor, "inputs": inputs, "outputs": outputs, "parents": parents})
	return id


static func change(tick: int, entity: String, field: String, old_value: Variant, new_value: Variant, parents: Array = []) -> int:
	if not enabled():
		return 0
	var id := _next_id
	_next_id += 1
	_emit({"r": "change", "id": id, "t": tick, "type": "change", "sys": "state", "entity": entity, "field": field, "old": old_value, "new": new_value, "parents": parents})
	return id


static func series(tick: int, name: String, value: float) -> void:
	if enabled():
		_emit({"r": "series", "t": tick, "name": name, "v": value})


static func entity(tick: int, id: String, kind: String, fields: Dictionary) -> void:
	if enabled():
		_emit({"r": "entity", "t": tick, "id": id, "kind": kind, "f": fields})


static func flush() -> void:
	if not _on or _buf.is_empty():
		return
	var f := FileAccess.open(_path, FileAccess.READ_WRITE)
	if f == null:
		return
	f.seek_end()
	f.store_string("\n".join(_buf) + "\n")
	_buf.clear()


## Write the trailer (record counts) and flush. Call once at the end of a run.
static func close(tick: int) -> void:
	if not enabled():
		return
	_buf.append(JSON.stringify({"r": "end", "t": tick, "records": _records, "dropped": _dropped, "sample": _sample}))
	flush()
