extends RefCounted
## One province of the simulated realm. Pure data plus a deterministic step.

var id: int
var population: float
var food: float
var gold: float
var unrest: float = 0.0


func _init(p_id: int, p_population: float, p_food: float) -> void:
	id = p_id
	population = p_population
	food = p_food
	gold = 0.0


## Advance one tick. All randomness comes from the caller's RandomNumberGenerator.
func step(rng: RandomNumberGenerator, tax_rate: float, harvest: float) -> float:
	var produced := population * 0.012 * harvest * rng.randf_range(0.9, 1.1)
	var eaten := population * 0.01
	food = max(0.0, food + produced - eaten)
	var starving := food <= 0.0
	var growth := 0.0004 if not starving else -0.002
	growth -= unrest * 0.0005
	population = max(1.0, population * (1.0 + growth))
	var taxes := population * 0.001 * tax_rate
	gold += taxes
	unrest = clamp(unrest + (tax_rate - 0.15) * 0.1 + (0.05 if starving else -0.01), 0.0, 1.0)
	return taxes


func snapshot() -> Array:
	# Rounded so float noise in printing never hides or fakes a divergence.
	return [id, snappedf(population, 0.001), snappedf(food, 0.001), snappedf(gold, 0.001), snappedf(unrest, 0.0001)]
