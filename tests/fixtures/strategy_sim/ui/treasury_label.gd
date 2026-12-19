extends Label
## Presentation only. The simulation must never depend on this folder.

const Economy := preload("res://sim/economy.gd")

var economy: Economy


func _process(_delta: float) -> void:
	if economy:
		text = "Treasury: %.0f" % economy.treasury
