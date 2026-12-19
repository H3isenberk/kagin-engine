extends Node2D
## Tiny top-down game for KIE playtesting tests: move with the move_* actions, collect coins,
## avoid the hazard, stay inside the arena. Logic only, so it runs headless.

const KSim := preload("res://addons/kie_sim/kie_sim.gd")
const ACTIONS := ["move_left", "move_right", "move_up", "move_down"]
const ARENA := Rect2(0, 0, 640, 360)
const HAZARD := Rect2(400, 200, 60, 60)

@export var speed := 180.0
var player := Vector2(320, 180)
var coins: Array[Vector2] = []
var collected := 0
var alive := true
var frame := 0
var frames_to_run := 600
var max_outside := 0.0


func _ready() -> void:
	for a in ACTIONS:
		if not InputMap.has_action(a):
			InputMap.add_action(a)
	var rng := RandomNumberGenerator.new()
	rng.seed = KSim.run_seed()
	for i in 12:
		coins.append(Vector2(rng.randf_range(20, 620), rng.randf_range(20, 340)))
	frames_to_run = KSim.frames(600)
	KSim.drive(get_tree())


func _physics_process(delta: float) -> void:
	if alive:
		var dir := Input.get_vector("move_left", "move_right", "move_up", "move_down")
		player += dir * speed * delta
		player = player.clamp(ARENA.position, ARENA.end)
		max_outside = max(max_outside, _outside_distance())
		for i in range(coins.size() - 1, -1, -1):
			if player.distance_to(coins[i]) < 16.0:
				coins.remove_at(i)
				collected += 1
		if HAZARD.has_point(player):
			alive = false
	frame += 1
	if frame % 30 == 0:
		KSim.checkpoint(frame, [snapped(player, Vector2(0.01, 0.01)), collected, alive])
	if frame >= frames_to_run:
		_finish()


func _outside_distance() -> float:
	var c := player.clamp(ARENA.position, ARENA.end)
	return player.distance_to(c)


func _finish() -> void:
	set_physics_process(false)
	KSim.metric("coins", collected, frame)
	KSim.metric("alive", 1.0 if alive else 0.0, frame)
	KSim.metric("max_outside_px", max_outside, frame)
	KSim.check("stays_in_arena", max_outside <= 0.0, "max %.1f px outside" % max_outside)
	if KSim.active():
		KSim.done(get_tree(), frame)
	else:
		get_tree().quit(0)
