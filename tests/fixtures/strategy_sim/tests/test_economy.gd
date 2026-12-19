extends SceneTree
## Headless test: godot --headless --path . --script res://tests/test_economy.gd

const Economy := preload("res://sim/economy.gd")


func _init() -> void:
	var failures := 0
	var a := Economy.new(42, 8, 0.2)
	var b := Economy.new(42, 8, 0.2)
	for i in 200:
		a.step()
		b.step()
	if var_to_str(a.state()) != var_to_str(b.state()):
		printerr("FAIL same seed diverged")
		failures += 1
	var c := Economy.new(43, 8, 0.2)
	for i in 200:
		c.step()
	if var_to_str(a.state()) == var_to_str(c.state()):
		printerr("FAIL different seeds gave identical state")
		failures += 1
	if a.total_population() <= 0.0:
		printerr("FAIL population collapsed")
		failures += 1
	print("test_economy: %d failures" % failures)
	quit(1 if failures else 0)
