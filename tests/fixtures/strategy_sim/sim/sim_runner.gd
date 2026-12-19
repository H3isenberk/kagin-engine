extends Node
## Headless simulation entry point. Under `kie sim run` it reads seed, params and frames
## from KieSim; started normally it runs a short demo and prints a summary.

const Economy := preload("res://sim/economy.gd")
const KSim := preload("res://addons/kie_sim/kie_sim.gd")

var economy: Economy
var frames_to_run: int
var frame := 0
var tick_usec_total := 0


func _ready() -> void:
	var tax: float = float(KSim.param("tax_rate", 0.15))
	var count: int = int(KSim.param("provinces", 24))
	economy = Economy.new(KSim.run_seed(), count, tax)
	frames_to_run = KSim.frames(360)


func _physics_process(_delta: float) -> void:
	var t0 := Time.get_ticks_usec()
	economy.step()
	tick_usec_total += Time.get_ticks_usec() - t0
	frame += 1
	if frame % 60 == 0:
		KSim.checkpoint(frame, economy.state())
	if frame >= frames_to_run:
		_finish()


func _finish() -> void:
	set_physics_process(false)
	KSim.metric("population", economy.total_population(), frame)
	KSim.metric("treasury", economy.treasury, frame)
	KSim.metric("unrest", economy.mean_unrest(), frame)
	KSim.metric("tick_us", float(tick_usec_total) / max(1, frame), frame)
	KSim.check("population_positive", economy.total_population() > 0.0)
	KSim.check("unrest_in_range", economy.mean_unrest() >= 0.0 and economy.mean_unrest() <= 1.0)
	if KSim.active():
		KSim.done(get_tree(), frame)
	else:
		print("Demo: population %.0f, treasury %.1f, unrest %.3f" % [economy.total_population(), economy.treasury, economy.mean_unrest()])
		get_tree().quit(0)
