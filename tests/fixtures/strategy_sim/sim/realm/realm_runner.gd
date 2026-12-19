extends Node
## Headless entry point for the realm simulation.
## User args (from the KIE runner): --kie-seed, --kie-frames (ticks), --kie-params (JSON),
##   --kie-world=<file> (World Observatory trace), --kie-snapshot-in=<file> (start from a
##   Digital Twin snapshot), --kie-snapshot-out=<file> + --kie-snapshot-at=<tick> (save one).
## Ticks run in a loop inside _physics_process batches, so a run is not limited to 60 ticks/s.

const KSim := preload("res://addons/kie_sim/kie_sim.gd")
const KWorld := preload("res://addons/kie_sim/kie_world.gd")
const KChronos := preload("res://addons/kie_sim/kie_chronos.gd")
const CHRONOS_VARS := ["tick", "population", "food", "treasury", "tax_rate", "unrest", "deaths", "riots", "crises"]
const Realm := preload("res://sim/realm/realm.gd")

var realm: Realm
var ticks := 360
var start_tick := 0
var snapshot_out := ""
var snapshot_at := -1
var batch := 30
var tick_usec := 0
var _args := {}


func _ready() -> void:
	for a in OS.get_cmdline_user_args():
		if a.begins_with("--kie-") and a.contains("="):
			var kv := a.trim_prefix("--kie-").split("=", true, 1)
			_args[kv[0]] = kv[1]
	var params := {}
	for k in Realm.DEFAULTS:
		var v = KSim.param(k, null)
		if v != null:
			params[k] = v
	if _args.has("snapshot-in"):
		# Digital Twin: rebuild the same world (topology comes from the snapshot's seed), load its
		# state, then apply parameter overrides. A different run seed branches the future
		# (new weather); the snapshot's own seed continues it exactly.
		var snap: Dictionary = KChronos.load_snapshot(_args["snapshot-in"])
		var base_params: Dictionary = snap["params"]
		realm = Realm.new(int(snap["seed"]), base_params)
		realm.load_state(snap["state"])
		for k in params:
			realm.p[k] = params[k]
		if params.has("tax_rate"):
			realm.tax_rate = float(params["tax_rate"])
		if params.has("policy"):
			realm.player = realm.Players.new(str(params["policy"]), KSim.run_seed())
		if KSim.run_seed() != int(snap["seed"]):
			realm.reseed(KSim.run_seed())
	else:
		realm = Realm.new(KSim.run_seed(), params)
	start_tick = realm.tick
	ticks = KSim.frames(360)
	snapshot_out = _args.get("snapshot-out", "")
	snapshot_at = int(_args.get("snapshot-at", "-1"))
	KChronos.configure(PackedStringArray(CHRONOS_VARS))


func _physics_process(_delta: float) -> void:
	for b in batch:
		if realm.tick - start_tick >= ticks:
			_finish()
			return
		if snapshot_out != "" and realm.tick == snapshot_at:
			_save_snapshot()
		if KChronos.on_tick(realm.tick, _snapshot, _vars()):
			_finish()
			return
		var t0 := Time.get_ticks_usec()
		realm.step()
		tick_usec += Time.get_ticks_usec() - t0
		if realm.tick % 30 == 0:
			KSim.checkpoint(realm.tick, realm.checkpoint_view())


func _snapshot() -> Dictionary:
	return {"schema": "kie-twin/1", "seed": realm.world_seed, "params": realm.p, "tick": realm.tick, "state": realm.state()}


func _vars() -> Dictionary:
	return {"tick": realm.tick, "population": realm.total_population(), "food": realm.total_food(), "treasury": realm.treasury, "tax_rate": realm.tax_rate, "unrest": realm.mean_unrest(), "deaths": realm.deaths, "riots": realm.riots, "crises": realm.crises}


func _save_snapshot() -> void:
	var f := FileAccess.open(snapshot_out, FileAccess.WRITE)
	f.store_var(_snapshot())
	f.close()


func _finish() -> void:
	set_physics_process(false)
	var ran: int = realm.tick - start_tick
	KChronos.on_finish(realm.tick, _snapshot, _vars())
	KSim.metric("population", realm.total_population(), realm.tick)
	KSim.metric("food", realm.total_food(), realm.tick)
	KSim.metric("treasury", realm.treasury, realm.tick)
	KSim.metric("tax_rate", realm.tax_rate, realm.tick)
	KSim.metric("unrest", realm.mean_unrest(), realm.tick)
	KSim.metric("deaths", realm.deaths, realm.tick)
	KSim.metric("riots", realm.riots, realm.tick)
	KSim.metric("crises", realm.crises, realm.tick)
	KSim.metric("granary", realm.granary, realm.tick)
	KSim.metric("tick_us", float(tick_usec) / max(1, ran), realm.tick)
	var cons := realm.conservation()
	KSim.metric("conservation_population", cons["population"], realm.tick)
	KSim.metric("conservation_food", cons["food"], realm.tick)
	KSim.metric("conservation_treasury", cons["treasury"], realm.tick)
	KSim.check("population_conserved", absf(cons["population"]) < 1e-9)
	KSim.check("food_conserved", absf(cons["food"]) < 1e-9)
	KSim.check("treasury_conserved", absf(cons["treasury"]) < 1e-9)
	KSim.check("population_positive", realm.total_population() > 0.0)
	KSim.check("no_negative_food", realm.food.count(0.0) >= 0 and _min(realm.food) >= 0.0)
	KSim.check("unrest_in_range", _min(realm.unrest) >= 0.0 and _max(realm.unrest) <= 1.0)
	if snapshot_out != "" and snapshot_at < 0:
		_save_snapshot()
	KWorld.close(realm.tick)
	if KSim.active():
		KSim.done(get_tree(), ran)
	else:
		print("realm: population %.0f, treasury %.1f, riots %d" % [realm.total_population(), realm.treasury, realm.riots])
		get_tree().quit(0)


func _min(a) -> float:
	var m := INF
	for v in a:
		m = min(m, v)
	return m


func _max(a) -> float:
	var m := -INF
	for v in a:
		m = max(m, v)
	return m
